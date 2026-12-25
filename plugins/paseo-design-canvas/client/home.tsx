import {
  type PluginClientContext,
  type PluginScreenProps,
  type PluginSidebarItemProps,
  useHosts,
  useSettings,
  useTranslation,
} from "@getpaseo/plugin/client";
import { Icon, Modal, ScrollView, SidebarRow, useToast } from "@getpaseo/plugin/client/ui";
import { focusManager, useQuery } from "@tanstack/react-query";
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
import { ActivityIndicator, Platform, Pressable, Text, View } from "react-native";
import type { DesignCategory } from "../shared/design";
import {
  type AggregatedDesignCopy,
  type AggregatedHomeDesign,
  type AggregatedHomeProject,
  compareAggregatedCards,
} from "../shared/home-aggregate";
import { designCanvasSettings, type PanelPlacement } from "../shared/settings";
import {
  canTriggerForegroundRefresh,
  computeHomeCoverQueryKey,
  consumeHomeDirty,
  getCrossHostHomeState,
  mutateHomeDesignStateCrossHost,
  noteForegroundRefresh,
  refreshAllOnlineHosts,
  runManualRemoteRefresh,
  runSilentBackgroundRemoteRefresh,
  subscribeCrossHostHomeStore,
} from "./cross-host-home-store";
import {
  type ConnectedDesignHostBridge,
  getCoverImageOnHost,
  getCoverOnHost,
  hasRegisteredDesignHost,
  openDesignOnHost,
  subscribeHostBridgeChanges,
} from "./host-bridge";
import { messages } from "./i18n";
import { PLUGIN_ICON_SVG } from "./icons";
import { livingStaleMeta, type Translate } from "./living";
import { Thumbnail } from "./thumbnail";

export const HOME_SCREEN_ID = "home";

const WORKSPACE_REVEAL_MS = 2_000;
const BRIDGE_CHANGE_DEBOUNCE_MS = 80;
const CARD_MIN = 256;
const CARD_MAX = 376;
const GAP = 18;
const THUMB_RATIO = 10 / 16;
const MAX_NATIVE_COVER_FETCH = 16;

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

interface ProjectSectionView {
  project: AggregatedHomeProject;
  label: string;
  liveCards: AggregatedHomeDesign[];
  newCards: AggregatedHomeDesign[];
  totalCount: number;
}

interface OpeningCard {
  identityKey: string;
  label: string;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function relativeTime(at: number, now: number, locale: string): string {
  if (!at || at <= 0) return "";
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

export function homeScreen(
  _client: PluginClientContext,
  bridge: ConnectedDesignHostBridge,
): ComponentType<PluginScreenProps> {
  return function HomeScreen(props) {
    return <Home {...props} bridge={bridge} />;
  };
}

function Home({
  theme,
  layout,
  navigation,
  host,
  bridge,
}: PluginScreenProps & { bridge: ConnectedDesignHostBridge }) {
  const colors = theme.colors;
  const compact = layout.compact;
  const { t, locale } = useTranslation(messages);
  const toast = useToast();
  const hosts = useHosts();
  const settings = useSettings(designCanvasSettings);
  const placement: PanelPlacement = settings.status === "ready" ? settings.values.defaultPlacement : "explorer";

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

  const onlineHostKey = useMemo(
    () =>
      hosts
        .filter((h) => h.status === "online")
        .map((h) => h.serverId)
        .sort()
        .join("|"),
    [hosts],
  );

  // Coalesced initial + online-host-set refresh, followed by at most one silent remote check (zero 8s polling).
  useEffect(() => {
    let cancelled = false;
    const isDirty = consumeHomeDirty();
    void refreshAllOnlineHosts({
      hosts: hostsRef.current,
      preferredHostId: hostIdRef.current,
      waitForPending: !isDirty,
    }).then(() => {
      if (cancelled) return;
      void runSilentBackgroundRemoteRefresh({
        hosts: hostsRef.current,
        preferredHostId: hostIdRef.current,
      });
    });
    return () => {
      cancelled = true;
    };
  }, [onlineHostKey, host.id]);

  const [bridgeRevision, setBridgeRevision] = useState(0);

  // Late-registering or disconnecting peer host bundles trigger one debounced diff-checked merge.
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const unsub = subscribeHostBridgeChanges(() => {
      setBridgeRevision((prev) => prev + 1);
      if (timer !== null) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        void refreshAllOnlineHosts({
          hosts: hostsRef.current,
          preferredHostId: hostIdRef.current,
          waitForPending: false,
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
        waitForPending: false,
      });
    });
  }, []);

  const committed = storeView.committed;
  const aggregated = committed?.aggregated ?? null;
  const projects = aggregated?.projects ?? [];
  const degradedHosts = aggregated?.degradedHosts ?? [];
  const multiHost = (aggregated?.onlineHostCount ?? 1) > 1;
  const snapshotNow = committed?.committedAtMs ?? Date.now();

  const [opening, setOpening] = useState<OpeningCard | null>(null);
  const [mutatingIdentityKey, setMutatingIdentityKey] = useState<string | null>(null);
  const [refreshingRemote, setRefreshingRemote] = useState(false);
  const [retryingDegraded, setRetryingDegraded] = useState(false);
  const [selectedProjectKey, setSelectedProjectKey] = useState<string | null>(null);
  const [showArchived, setShowArchived] = useState(false);
  // Key the open Action Modal by canonical identityKey so it always reads the latest card state.
  const [menuIdentityKey, setMenuIdentityKey] = useState<string | null>(null);
  const [innerWidth, setInnerWidth] = useState(0);

  const labelForProject = useCallback(
    (project: AggregatedHomeProject) => {
      if (project.unassigned || !project.project.trim()) return t("homeUnassignedProject");
      return project.hostDisambiguator ? `${project.project} · ${project.hostDisambiguator}` : project.project;
    },
    [t],
  );

  const {
    archivedCount,
    activeCount,
    filterableProjects,
    sections,
    visibleCount,
    hasAnySyncRepo,
    cardsByIdentity,
  } = useMemo(() => {
    let archivedTotal = 0;
    let activeTotal = 0;
    let syncRepoFound = false;

    const filterProjects: Array<{ projectKey: string; label: string; count: number }> = [];
    const builtSections: ProjectSectionView[] = [];
    const byId = new Map<string, AggregatedHomeDesign>();

    for (const project of projects) {
      if (
        project.repositoryId &&
        (project.syncPolicy === "allowed_private" ||
          project.syncPolicy === "allowed_public" ||
          project.syncPolicy === "blocked_unknown")
      ) {
        syncRepoFound = true;
      }
      const pLabel = labelForProject(project);
      let projVisibleCount = 0;
      const liveCards: AggregatedHomeDesign[] = [];
      const newCards: AggregatedHomeDesign[] = [];

      for (const design of project.designs) {
        byId.set(design.identityKey, design);
        if (design.archived) archivedTotal += 1;
        else activeTotal += 1;

        if (design.archived !== showArchived) continue;
        projVisibleCount += 1;
        if (design.category === "live") liveCards.push(design);
        else newCards.push(design);
      }

      if (projVisibleCount > 0) {
        filterProjects.push({ projectKey: project.projectKey, label: pLabel, count: projVisibleCount });
        builtSections.push({
          project,
          label: pLabel,
          liveCards: [...liveCards].sort(compareAggregatedCards),
          newCards: [...newCards].sort(compareAggregatedCards),
          totalCount: projVisibleCount,
        });
      }
    }

    const validSelected =
      selectedProjectKey && filterProjects.some((p) => p.projectKey === selectedProjectKey) ? selectedProjectKey : null;
    const shownSections = validSelected
      ? builtSections.filter((s) => s.project.projectKey === validSelected)
      : builtSections;
    const shownCount = shownSections.reduce((sum, s) => sum + s.totalCount, 0);

    return {
      archivedCount: archivedTotal,
      activeCount: activeTotal,
      filterableProjects: filterProjects,
      sections: shownSections,
      visibleCount: shownCount,
      hasAnySyncRepo: Boolean(aggregated?.hasSyncRepos) || syncRepoFound,
      cardsByIdentity: byId,
    };
  }, [projects, aggregated?.hasSyncRepos, labelForProject, showArchived, selectedProjectKey]);

  const menuCard = menuIdentityKey ? (cardsByIdentity.get(menuIdentityKey) ?? null) : null;

  const activeProjectFilter =
    selectedProjectKey && filterableProjects.some((p) => p.projectKey === selectedProjectKey)
      ? selectedProjectKey
      : null;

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

  const handleRetryDegraded = useCallback(async () => {
    if (retryingDegraded) return;
    setRetryingDegraded(true);
    try {
      await refreshAllOnlineHosts({
        hosts: hostsRef.current,
        preferredHostId: hostIdRef.current,
        waitForPending: true,
        retryUnidentified: true,
      });
    } finally {
      setRetryingDegraded(false);
    }
  }, [retryingDegraded]);

  const mutateCardState = useCallback(
    async (
      card: AggregatedHomeDesign,
      patch: { pinned?: boolean; archived?: boolean; category?: DesignCategory | null },
      successMessage: string,
    ) => {
      if (mutatingIdentityKey) return;
      setMutatingIdentityKey(card.identityKey);
      try {
        await mutateHomeDesignStateCrossHost({
          card,
          patch,
          hosts: hostsRef.current,
          preferredHostId: hostIdRef.current,
        });
        setMenuIdentityKey(null);
        toast.show(successMessage, { variant: "success" });
      } catch (failure) {
        toast.error(t("error", { error: describe(failure) }));
      } finally {
        setMutatingIdentityKey(null);
      }
    },
    [mutatingIdentityKey, t, toast],
  );

  const openingLabel = useCallback(
    (source: "local" | "remote", orphaned: boolean): string =>
      t(source === "remote" ? "homePullingDesign" : orphaned ? "homeOpeningFresh" : "homeOpening"),
    [t],
  );

  const openCard = useCallback(
    async (card: AggregatedHomeDesign) => {
      if (opening) return;
      if (card.ownerServerId !== host.id && !navigation) {
        toast.error(t("homeNavigationUnavailable"));
        return;
      }
      setOpening({ identityKey: card.identityKey, label: openingLabel(card.source, card.orphaned) });
      try {
        const result = await openDesignOnHost(card.ownerServerId, {
          navigation,
          source: card.source,
          repositoryId: card.repositoryId,
          designId: card.primaryOpenDesignId,
          remoteCommit: card.remoteCommit,
          remoteContentDigest: card.remoteContentDigest ?? null,
          preferredWorkspaceId: card.projectActiveWorkspaceId,
          workspaceId: card.workspaceId,
          storageKey: card.storageKey,
          slug: card.slug,
          placement,
          compact,
        });
        if (result.cancelled) {
          setOpening(null);
          return;
        }
        if (result.agentError) toast.error(t("homeOpenedWithoutChat", { error: result.agentError }));
        setTimeout(() => {
          setOpening(null);
          if (result.fresh || card.source === "remote") {
            void refreshAllOnlineHosts({
              hosts: hostsRef.current,
              preferredHostId: hostIdRef.current,
              onlyServerIds: [card.ownerServerId],
            });
          }
        }, WORKSPACE_REVEAL_MS);
      } catch (failure) {
        toast.error(t("homeOpenFailed", { title: card.title, error: describe(failure) }));
        setOpening(null);
      }
    },
    [compact, host.id, navigation, opening, openingLabel, placement, t, toast],
  );

  const openAlternateCopy = useCallback(
    async (card: AggregatedHomeDesign, copy: AggregatedDesignCopy) => {
      if (opening) return;
      // If pulling a divergent remote copy into this host's sole active workspace would collide with
      // the local copy of the same slug, route straight to the local copy so the user can sync safely
      // inside the canvas without triggering a directory collision error.
      if (copy.pullCollidesWithLocal && card.source === "local" && card.ownerServerId === copy.serverId) {
        setMenuIdentityKey(null);
        await openCard(card);
        return;
      }
      if (copy.serverId !== host.id && !navigation) {
        toast.error(t("homeNavigationUnavailable"));
        return;
      }
      setMenuIdentityKey(null);
      setOpening({ identityKey: card.identityKey, label: openingLabel(copy.source, copy.orphaned) });
      try {
        const result = await openDesignOnHost(copy.serverId, {
          navigation,
          source: copy.source,
          repositoryId: copy.repositoryId,
          designId: copy.designId,
          remoteCommit: copy.remoteCommit,
          remoteContentDigest: copy.remoteContentDigest,
          preferredWorkspaceId: copy.pullCollidesWithLocal ? null : copy.targetActiveWorkspaceId,
          workspaceId: copy.workspaceId,
          storageKey: copy.storageKey,
          slug: copy.slug,
          placement,
          compact,
        });
        if (result.cancelled) {
          setOpening(null);
          return;
        }
        if (result.agentError) toast.error(t("homeOpenedWithoutChat", { error: result.agentError }));
        setTimeout(() => {
          setOpening(null);
          if (result.fresh || copy.source === "remote") {
            void refreshAllOnlineHosts({
              hosts: hostsRef.current,
              preferredHostId: hostIdRef.current,
              onlyServerIds: [copy.serverId],
            });
          }
        }, WORKSPACE_REVEAL_MS);
      } catch (failure) {
        toast.error(t("homeOpenFailed", { title: card.title, error: describe(failure) }));
        setOpening(null);
      }
    },
    [compact, host.id, navigation, openCard, opening, openingLabel, placement, t, toast],
  );

  const styles = useMemo(() => makeStyles(colors, compact), [colors, compact]);

  let nativeCoverBudgetIndex = 0;

  const metaForCard = useCallback(
    (card: AggregatedHomeDesign): string => {
      const parts: string[] = [];
      if (card.source === "remote") parts.push(t("homeRemoteBadge"));
      else if (card.contentConflict && card.alternateCopies.length > 0) {
        parts.push(t("homeOtherCopiesCue", { count: card.alternateCopies.length }));
      }
      const rel = relativeTime(card.updatedAt, snapshotNow, locale);
      if (rel) parts.push(rel);
      return parts.join(" · ");
    },
    [locale, snapshotNow, t],
  );

  const livingBadgeForCard = useCallback(
    (card: AggregatedHomeDesign): { text: string; tone: "ready" | "stale" } | null => {
      if (card.livingCandidateReady) return { text: t("homeLivingReadyShort"), tone: "ready" };
      if (card.livingStatus === "stale" || card.livingStatus === "failed") {
        return { text: livingStaleMeta(card, t as unknown as Translate), tone: "stale" };
      }
      return null;
    },
    [t],
  );

  const kindLabelFor = useCallback(
    (card: AggregatedHomeDesign): string | null => {
      if (!card.kind) return null;
      if (card.kind === "prototype") return t("kind_prototype");
      if (card.kind === "wireframe") return t("kind_wireframe");
      if (card.kind === "slides") return t("kind_slides");
      return t("kind_other");
    },
    [t],
  );

  const artboardsLabelFor = useCallback(
    (card: AggregatedHomeDesign): string | null =>
      card.artboards > 0 ? t("artboards", { count: card.artboards }) : null,
    [t],
  );

  const commentsLabel = useCallback(
    (card: AggregatedHomeDesign): string | null =>
      card.openComments > 0 ? t("openComments", { count: card.openComments }) : null,
    [t],
  );

  const pinLabel = useCallback((pinned: boolean) => (pinned ? t("homeUnpin") : t("homePin")), [t]);

  const handleTogglePin = useCallback(
    (card: AggregatedHomeDesign) => {
      void mutateCardState(
        card,
        { pinned: !card.pinned },
        card.pinned
          ? t("homeUnpinnedToast", { title: card.title })
          : t("homePinnedToast", { title: card.title }),
      );
    },
    [mutateCardState, t],
  );

  const handleOpenMenu = useCallback((card: AggregatedHomeDesign) => {
    setMenuIdentityKey(card.identityKey);
  }, []);

  const copyLabelFor = (copy: AggregatedDesignCopy): string => {
    const parts: string[] = [];
    if (multiHost && copy.hostLabel) parts.push(copy.hostLabel);
    if (copy.source === "remote") parts.push(t("homeRemoteBadge"));
    else if (copy.orphaned) parts.push(copy.workspaceName || t("homeCopyOrphaned"));
    else if (copy.workspaceName) parts.push(copy.workspaceName);
    return parts.join(" · ") || copy.slug;
  };

  return (
    <View style={styles.screen}>
      <ScrollView style={{ flex: 1 }} contentContainerStyle={styles.listPane}>
        <View
          style={styles.inner}
          onLayout={(event) => {
            const nextW = Math.round(event.nativeEvent.layout.width);
            if (nextW > 0 && nextW !== innerWidth) setInnerWidth(nextW);
          }}
        >
          {/* Responsive toolbar: on desktop, filters + utilities share one row; on compact mobile, utilities sit cleanly above a 100%-width filter strip */}
          <View style={styles.listHeader}>
            {compact ? (
              <>
                {showArchived || hasAnySyncRepo || archivedCount > 0 ? (
                  <View style={styles.compactUtilityRow}>
                    {showArchived ? (
                      <View style={styles.titleRow}>
                        <Text style={styles.archivedHeading}>{t("homeArchivedToggle")}</Text>
                        <View style={styles.countPill}>
                          <Text style={styles.countPillText}>{visibleCount}</Text>
                        </View>
                      </View>
                    ) : (
                      <View style={{ flex: 1 }} />
                    )}
                    <View style={styles.headerActions}>
                      {hasAnySyncRepo ? (
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={t("homeRefreshRemote")}
                          disabled={refreshingRemote}
                          onPress={() => void handleManualRefreshRemote()}
                          style={(state) => [
                            styles.utilityBtn,
                            refreshingRemote && styles.disabled,
                            (state as PressState).hovered && styles.hover,
                          ]}
                        >
                          {refreshingRemote ? (
                            <ActivityIndicator size="small" color={colors.foregroundMuted} />
                          ) : (
                            <Icon name="RefreshCw" size={14} color={colors.foregroundMuted} />
                          )}
                          <Text style={styles.utilityBtnText}>
                            {refreshingRemote ? t("homeRefreshingRemote") : t("homeRefreshRemote")}
                          </Text>
                        </Pressable>
                      ) : null}

                      {archivedCount > 0 || showArchived ? (
                        <Pressable
                          accessibilityRole="button"
                          accessibilityState={{ selected: showArchived }}
                          onPress={() => {
                            setShowArchived((prev) => !prev);
                            setSelectedProjectKey(null);
                          }}
                          style={(state) => [
                            styles.utilityBtn,
                            showArchived && styles.utilityBtnActive,
                            !showArchived && (state as PressState).hovered && styles.hover,
                          ]}
                        >
                          <Icon
                            name="Archive"
                            size={14}
                            color={showArchived ? colors.surface0 : colors.foregroundMuted}
                          />
                          <Text style={[styles.utilityBtnText, showArchived && styles.utilityBtnTextActive]}>
                            {t("homeArchivedToggle")}
                            {archivedCount > 0 ? ` (${archivedCount})` : ""}
                          </Text>
                        </Pressable>
                      ) : null}
                    </View>
                  </View>
                ) : null}

                {filterableProjects.length > 1 ? (
                  <ScrollView
                    horizontal
                    showsHorizontalScrollIndicator={false}
                    contentContainerStyle={[styles.filters, { paddingRight: 20 }]}
                  >
                    <Pressable
                      accessibilityRole="button"
                      accessibilityState={{ selected: activeProjectFilter === null }}
                      onPress={() => setSelectedProjectKey(null)}
                      style={(state) => [
                        styles.filter,
                        activeProjectFilter === null && styles.filterOn,
                        activeProjectFilter !== null && (state as PressState).hovered && styles.hover,
                      ]}
                    >
                      <Text
                        style={[styles.filterText, activeProjectFilter === null && styles.filterTextOn]}
                        numberOfLines={1}
                      >
                        {t("allProjects")} · {showArchived ? archivedCount : activeCount}
                      </Text>
                    </Pressable>

                    {filterableProjects.map((item) => {
                      const on = activeProjectFilter === item.projectKey;
                      return (
                        <Pressable
                          key={item.projectKey}
                          accessibilityRole="button"
                          accessibilityState={{ selected: on }}
                          onPress={() => setSelectedProjectKey(item.projectKey)}
                          style={(state) => [
                            styles.filter,
                            on && styles.filterOn,
                            !on && (state as PressState).hovered && styles.hover,
                          ]}
                        >
                          <Text style={[styles.filterText, on && styles.filterTextOn]} numberOfLines={1}>
                            {item.label} · {item.count}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </ScrollView>
                ) : null}
              </>
            ) : (
              <>
                <View style={styles.headerTopRow}>
                  <View style={styles.filterBarSlot}>
                    {showArchived ? (
                      <View style={styles.titleRow}>
                        <Text style={styles.archivedHeading}>{t("homeArchivedToggle")}</Text>
                        <View style={styles.countPill}>
                          <Text style={styles.countPillText}>{visibleCount}</Text>
                        </View>
                      </View>
                    ) : filterableProjects.length > 1 ? (
                      <ScrollView
                        horizontal
                        showsHorizontalScrollIndicator={false}
                        contentContainerStyle={styles.filters}
                      >
                        <Pressable
                          accessibilityRole="button"
                          accessibilityState={{ selected: activeProjectFilter === null }}
                          onPress={() => setSelectedProjectKey(null)}
                          style={(state) => [
                            styles.filter,
                            activeProjectFilter === null && styles.filterOn,
                            activeProjectFilter !== null && (state as PressState).hovered && styles.hover,
                          ]}
                        >
                          <Text
                            style={[styles.filterText, activeProjectFilter === null && styles.filterTextOn]}
                            numberOfLines={1}
                          >
                            {t("allProjects")} · {activeCount}
                          </Text>
                        </Pressable>

                        {filterableProjects.map((item) => {
                          const on = activeProjectFilter === item.projectKey;
                          return (
                            <Pressable
                              key={item.projectKey}
                              accessibilityRole="button"
                              accessibilityState={{ selected: on }}
                              onPress={() => setSelectedProjectKey(item.projectKey)}
                              style={(state) => [
                                styles.filter,
                                on && styles.filterOn,
                                !on && (state as PressState).hovered && styles.hover,
                              ]}
                            >
                              <Text style={[styles.filterText, on && styles.filterTextOn]} numberOfLines={1}>
                                {item.label} · {item.count}
                              </Text>
                            </Pressable>
                          );
                        })}
                      </ScrollView>
                    ) : (
                      <View style={styles.titleRow}>
                        <Text style={styles.archivedHeading}>{t("allProjects")}</Text>
                        <View style={styles.countPill}>
                          <Text style={styles.countPillText}>{visibleCount}</Text>
                        </View>
                      </View>
                    )}
                  </View>

                  <View style={styles.headerActions}>
                    {hasAnySyncRepo ? (
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={t("homeRefreshRemote")}
                        disabled={refreshingRemote}
                        onPress={() => void handleManualRefreshRemote()}
                        style={(state) => [
                          styles.utilityBtn,
                          refreshingRemote && styles.disabled,
                          (state as PressState).hovered && styles.hover,
                        ]}
                      >
                        {refreshingRemote ? (
                          <ActivityIndicator size="small" color={colors.foregroundMuted} />
                        ) : (
                          <Icon name="RefreshCw" size={14} color={colors.foregroundMuted} />
                        )}
                        <Text style={styles.utilityBtnText}>
                          {refreshingRemote ? t("homeRefreshingRemote") : t("homeRefreshRemote")}
                        </Text>
                      </Pressable>
                    ) : null}

                    {archivedCount > 0 || showArchived ? (
                      <Pressable
                        accessibilityRole="button"
                        accessibilityState={{ selected: showArchived }}
                        onPress={() => {
                          setShowArchived((prev) => !prev);
                          setSelectedProjectKey(null);
                        }}
                        style={(state) => [
                          styles.utilityBtn,
                          showArchived && styles.utilityBtnActive,
                          !showArchived && (state as PressState).hovered && styles.hover,
                        ]}
                      >
                        <Icon
                          name="Archive"
                          size={14}
                          color={showArchived ? colors.surface0 : colors.foregroundMuted}
                        />
                        <Text style={[styles.utilityBtnText, showArchived && styles.utilityBtnTextActive]}>
                          {t("homeArchivedToggle")}
                          {archivedCount > 0 ? ` (${archivedCount})` : ""}
                        </Text>
                      </Pressable>
                    ) : null}
                  </View>
                </View>

                {showArchived && filterableProjects.length > 1 ? (
                  <ScrollView
                    horizontal
                    showsHorizontalScrollIndicator={false}
                    contentContainerStyle={styles.filters}
                  >
                    <Pressable
                      accessibilityRole="button"
                      accessibilityState={{ selected: activeProjectFilter === null }}
                      onPress={() => setSelectedProjectKey(null)}
                      style={(state) => [
                        styles.filter,
                        activeProjectFilter === null && styles.filterOn,
                        activeProjectFilter !== null && (state as PressState).hovered && styles.hover,
                      ]}
                    >
                      <Text
                        style={[styles.filterText, activeProjectFilter === null && styles.filterTextOn]}
                        numberOfLines={1}
                      >
                        {t("allProjects")} · {archivedCount}
                      </Text>
                    </Pressable>

                    {filterableProjects.map((item) => {
                      const on = activeProjectFilter === item.projectKey;
                      return (
                        <Pressable
                          key={item.projectKey}
                          accessibilityRole="button"
                          accessibilityState={{ selected: on }}
                          onPress={() => setSelectedProjectKey(item.projectKey)}
                          style={(state) => [
                            styles.filter,
                            on && styles.filterOn,
                            !on && (state as PressState).hovered && styles.hover,
                          ]}
                        >
                          <Text style={[styles.filterText, on && styles.filterTextOn]} numberOfLines={1}>
                            {item.label} · {item.count}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </ScrollView>
                ) : null}
              </>
            )}
          </View>

          {degradedHosts.length > 0 ? (
            <View style={styles.degradedBar}>
              <Icon name="AlertCircle" size={14} color={colors.statusWarning} />
              <Text style={styles.degradedText} numberOfLines={2}>
                {t("homeHostDegraded", {
                  hosts: degradedHosts.map((h) => h.hostLabel).join(", "),
                })}
              </Text>
              <Pressable
                accessibilityRole="button"
                disabled={retryingDegraded}
                onPress={() => void handleRetryDegraded()}
                style={(state) => [
                  styles.degradedRetryBtn,
                  retryingDegraded && styles.disabled,
                  (state as PressState).hovered && styles.hover,
                ]}
              >
                <Text style={styles.degradedRetryText}>{t("homeRetry")}</Text>
              </Pressable>
            </View>
          ) : null}

          {storeView.error ? (
            <Text style={styles.error}>{t("error", { error: storeView.error })}</Text>
          ) : null}

          {storeView.isInitialLoading && !committed ? (
            <View style={styles.emptyBox}>
              <ActivityIndicator size="small" color={colors.foregroundMuted} />
            </View>
          ) : null}

          {committed && sections.length === 0 ? (
            <View style={styles.emptyBox}>
              <View style={styles.emptyIcon}>
                {showArchived ? (
                  <Icon name="Archive" size={24} color={colors.foregroundMuted} />
                ) : (
                  <Icon icon={{ svg: PLUGIN_ICON_SVG }} size={24} color={colors.accent} />
                )}
              </View>
              <Text style={styles.emptyHeading}>
                {showArchived ? t("homeArchivedEmptyTitle") : t("emptyTitle")}
              </Text>
              <Text style={styles.emptyBody}>
                {showArchived ? t("homeArchivedEmptyBody") : t("emptyGuide")}
              </Text>
              {!showArchived && hasAnySyncRepo ? (
                <Pressable
                  accessibilityRole="button"
                  disabled={refreshingRemote}
                  onPress={() => void handleManualRefreshRemote()}
                  style={(state) => [
                    styles.utilityBtn,
                    { marginTop: 12 },
                    refreshingRemote && styles.disabled,
                    (state as PressState).hovered && styles.hover,
                  ]}
                >
                  {refreshingRemote ? (
                    <ActivityIndicator size="small" color={colors.foregroundMuted} />
                  ) : (
                    <Icon name="RefreshCw" size={14} color={colors.foregroundMuted} />
                  )}
                  <Text style={styles.utilityBtnText}>
                    {refreshingRemote ? t("homeRefreshingRemote") : t("homeRefreshRemote")}
                  </Text>
                </Pressable>
              ) : null}
            </View>
          ) : null}

          {/* Project-Grouped Sections with Live / New Subsections */}
          {sections.map((section) => {
            const showProjectHeader = activeProjectFilter === null || filterableProjects.length <= 1;
            const liveStartIndex = nativeCoverBudgetIndex;
            nativeCoverBudgetIndex += section.liveCards.length;
            const newStartIndex = nativeCoverBudgetIndex;
            nativeCoverBudgetIndex += section.newCards.length;

            const sideBySideCategories =
              !compact &&
              innerWidth >= 840 &&
              section.liveCards.length > 0 &&
              section.newCards.length > 0;
            const liveWeight = Math.min(2, Math.max(1, section.liveCards.length));
            const newWeight = Math.min(2, Math.max(1, section.newCards.length));
            const liveMaxWidth = section.liveCards.length * CARD_MAX + Math.max(0, section.liveCards.length - 1) * GAP;
            const newMaxWidth = section.newCards.length * CARD_MAX + Math.max(0, section.newCards.length - 1) * GAP;

            return (
              <View key={section.project.projectKey} style={styles.projectSection}>
                {showProjectHeader ? (
                  <View style={styles.projectHeader}>
                    <View style={styles.projectHeaderLeft}>
                      <Icon
                        name={section.project.unassigned ? "FolderOpen" : "Folder"}
                        size={15}
                        color={colors.foregroundMuted}
                      />
                      <Text style={styles.projectHeading} numberOfLines={1}>
                        {section.label}
                      </Text>
                      <View style={styles.sectionCountBadge}>
                        <Text style={styles.sectionCountText}>{section.totalCount}</Text>
                      </View>
                    </View>
                    {section.project.repositoryId &&
                    (section.project.syncPolicy === "allowed_private" ||
                      section.project.syncPolicy === "allowed_public") ? (
                      <View style={styles.repoCue}>
                        <Icon name="Cloud" size={12} color={colors.foregroundMuted} />
                        <Text style={styles.repoCueText} numberOfLines={1}>
                          {section.project.repositoryId}
                        </Text>
                      </View>
                    ) : null}
                  </View>
                ) : null}

                <View style={sideBySideCategories ? styles.categorySplitRow : styles.categoryStack}>
                  {section.liveCards.length > 0 ? (
                    <View
                      style={[
                        styles.categoryBlock,
                        sideBySideCategories && { flex: liveWeight, maxWidth: liveMaxWidth, minWidth: 0 },
                      ]}
                    >
                      <View style={styles.categoryHeader}>
                        <View style={[styles.categoryDot, { backgroundColor: colors.accent }]} />
                        <Text style={styles.categoryHeading}>{t("homeCategoryLive")}</Text>
                        <Text style={styles.categoryCount}>{section.liveCards.length}</Text>
                      </View>
                      <Grid
                        cards={section.liveCards}
                        baseIndex={liveStartIndex}
                        fallbackWidth={sideBySideCategories ? 0 : innerWidth}
                        bridgeRevision={bridgeRevision}
                        colors={colors}
                        styles={styles}
                        compact={compact}
                        opening={opening}
                        mutatingIdentityKey={mutatingIdentityKey}
                        kindLabelFor={kindLabelFor}
                        artboardsLabelFor={artboardsLabelFor}
                        meta={metaForCard}
                        livingBadgeFor={livingBadgeForCard}
                        commentsLabel={commentsLabel}
                        moreLabel={t("moreActions")}
                        pinLabel={pinLabel}
                        onOpen={openCard}
                        onTogglePin={handleTogglePin}
                        onOpenMenu={handleOpenMenu}
                      />
                    </View>
                  ) : null}

                  {section.newCards.length > 0 ? (
                    <View
                      style={[
                        styles.categoryBlock,
                        sideBySideCategories && { flex: newWeight, maxWidth: newMaxWidth, minWidth: 0 },
                      ]}
                    >
                      <View style={styles.categoryHeader}>
                        <View style={[styles.categoryDot, { backgroundColor: colors.foregroundMuted }]} />
                        <Text style={styles.categoryHeading}>{t("homeCategoryNew")}</Text>
                        <Text style={styles.categoryCount}>{section.newCards.length}</Text>
                      </View>
                      <Grid
                        cards={section.newCards}
                        baseIndex={newStartIndex}
                        fallbackWidth={sideBySideCategories ? 0 : innerWidth}
                        bridgeRevision={bridgeRevision}
                        colors={colors}
                        styles={styles}
                        compact={compact}
                        opening={opening}
                        mutatingIdentityKey={mutatingIdentityKey}
                        kindLabelFor={kindLabelFor}
                        artboardsLabelFor={artboardsLabelFor}
                        meta={metaForCard}
                        livingBadgeFor={livingBadgeForCard}
                        commentsLabel={commentsLabel}
                        moreLabel={t("moreActions")}
                        pinLabel={pinLabel}
                        onOpen={openCard}
                        onTogglePin={handleTogglePin}
                        onOpenMenu={handleOpenMenu}
                      />
                    </View>
                  ) : null}
                </View>
              </View>
            );
          })}
        </View>
      </ScrollView>

      {/* Card Organization & Alternate Copy Action Modal */}
      <Modal
        open={menuCard !== null}
        onOpenChange={(openNow) => {
          if (!openNow && !mutatingIdentityKey) setMenuIdentityKey(null);
        }}
        title={menuCard?.title ?? t("homeActionMenuTitle")}
      >
        <Modal.Content>
          {menuCard ? (
            <View style={{ gap: 10 }}>
              <Pressable
                accessibilityRole="button"
                disabled={mutatingIdentityKey !== null}
                onPress={() =>
                  void mutateCardState(
                    menuCard,
                    { pinned: !menuCard.pinned },
                    menuCard.pinned
                      ? t("homeUnpinnedToast", { title: menuCard.title })
                      : t("homePinnedToast", { title: menuCard.title }),
                  )
                }
                style={(state) => [
                  styles.sheetActionBtn,
                  mutatingIdentityKey !== null && styles.disabled,
                  (state as PressState).hovered && styles.hover,
                ]}
              >
                <Icon
                  name={menuCard.pinned ? "PinOff" : "Pin"}
                  size={16}
                  color={menuCard.pinned ? colors.accent : colors.foreground}
                />
                <Text style={styles.sheetActionText}>
                  {menuCard.pinned ? t("homeUnpin") : t("homePin")}
                </Text>
              </Pressable>

              <Pressable
                accessibilityRole="button"
                disabled={mutatingIdentityKey !== null}
                onPress={() => {
                  const targetCat: DesignCategory = menuCard.category === "live" ? "new" : "live";
                  void mutateCardState(
                    menuCard,
                    { category: targetCat },
                    targetCat === "live"
                      ? t("homeCategoryLiveToast", { title: menuCard.title })
                      : t("homeCategoryNewToast", { title: menuCard.title }),
                  );
                }}
                style={(state) => [
                  styles.sheetActionBtn,
                  mutatingIdentityKey !== null && styles.disabled,
                  (state as PressState).hovered && styles.hover,
                ]}
              >
                <Icon
                  name={menuCard.category === "live" ? "Layers" : "Radio"}
                  size={16}
                  color={menuCard.category === "live" ? colors.foreground : colors.accent}
                />
                <Text style={styles.sheetActionText}>
                  {menuCard.category === "live" ? t("homeMoveToNew") : t("homeMoveToLive")}
                </Text>
              </Pressable>

              {menuCard.categoryOverride !== null ? (
                <Pressable
                  accessibilityRole="button"
                  disabled={mutatingIdentityKey !== null}
                  onPress={() =>
                    void mutateCardState(
                      menuCard,
                      { category: null },
                      menuCard.hasLiving
                        ? t("homeCategoryLiveToast", { title: menuCard.title })
                        : t("homeCategoryNewToast", { title: menuCard.title }),
                    )
                  }
                  style={(state) => [
                    styles.sheetActionBtn,
                    mutatingIdentityKey !== null && styles.disabled,
                    (state as PressState).hovered && styles.hover,
                  ]}
                >
                  <Icon name="RotateCcw" size={15} color={colors.foregroundMuted} />
                  <Text style={styles.sheetActionTextMuted}>{t("homeResetCategoryAuto")}</Text>
                </Pressable>
              ) : null}

              <Pressable
                accessibilityRole="button"
                disabled={mutatingIdentityKey !== null}
                onPress={() =>
                  void mutateCardState(
                    menuCard,
                    { archived: !menuCard.archived },
                    menuCard.archived
                      ? t("homeUnarchivedToast", { title: menuCard.title })
                      : t("homeArchivedToast", { title: menuCard.title }),
                  )
                }
                style={(state) => [
                  styles.sheetActionBtn,
                  mutatingIdentityKey !== null && styles.disabled,
                  (state as PressState).hovered && styles.hover,
                ]}
              >
                <Icon
                  name={menuCard.archived ? "ArchiveRestore" : "Archive"}
                  size={16}
                  color={menuCard.archived ? colors.accent : colors.foreground}
                />
                <Text style={styles.sheetActionText}>
                  {menuCard.archived ? t("homeUnarchive") : t("homeArchive")}
                </Text>
              </Pressable>

              {menuCard.alternateCopies.length > 0 ? (
                <View style={styles.copiesSection}>
                  <Text style={styles.copiesHeading}>{t("homeOtherCopiesHeading")}</Text>
                  {menuCard.source === "local" &&
                  menuCard.alternateCopies.some((c) => c.source === "remote" && c.divergent) ? (
                    <Text style={styles.copiesHint}>{t("homeCopyRemoteSyncHint")}</Text>
                  ) : null}
                  {menuCard.alternateCopies.map((copy) => {
                    const rel = relativeTime(copy.updatedAt, snapshotNow, locale);
                    return (
                      <Pressable
                        key={copy.copyId}
                        accessibilityRole="button"
                        disabled={opening !== null}
                        onPress={() => void openAlternateCopy(menuCard, copy)}
                        style={(state) => [
                          styles.copyRowBtn,
                          opening !== null && styles.disabled,
                          (state as PressState).hovered && styles.hover,
                        ]}
                      >
                        <Icon
                          name={copy.source === "remote" ? "Cloud" : copy.orphaned ? "Archive" : "Monitor"}
                          size={14}
                          color={colors.foregroundMuted}
                        />
                        <View style={{ flex: 1, minWidth: 0 }}>
                          <Text style={styles.copyRowTitle} numberOfLines={1}>
                            {copyLabelFor(copy)}
                          </Text>
                          <Text style={styles.copyRowMeta} numberOfLines={1}>
                            {[
                              copy.pullCollidesWithLocal
                                ? t("homeCopyOpenLocalToSync")
                                : copy.divergent
                                  ? t("homeCopyDivergent")
                                  : null,
                              rel || null,
                            ]
                              .filter(Boolean)
                              .join(" · ")}
                          </Text>
                        </View>
                        <Icon name="ArrowUpRight" size={14} color={colors.foregroundMuted} />
                      </Pressable>
                    );
                  })}
                </View>
              ) : null}

              <View style={styles.syncNoteRow}>
                <Icon
                  name={menuCard.syncScope === "github" ? "Cloud" : "HardDrive"}
                  size={13}
                  color={colors.foregroundMuted}
                />
                <Text style={styles.syncNoteText}>
                  {menuCard.syncScope === "github" ? t("homeSyncScopeGithub") : t("homeSyncScopeLocal")}
                </Text>
              </View>
            </View>
          ) : null}
        </Modal.Content>
      </Modal>
    </View>
  );
}

function Grid({
  cards,
  baseIndex,
  fallbackWidth,
  bridgeRevision,
  colors,
  styles,
  compact,
  opening,
  mutatingIdentityKey,
  kindLabelFor,
  artboardsLabelFor,
  meta,
  livingBadgeFor,
  commentsLabel,
  moreLabel,
  pinLabel,
  onOpen,
  onTogglePin,
  onOpenMenu,
}: {
  cards: AggregatedHomeDesign[];
  baseIndex: number;
  fallbackWidth: number;
  bridgeRevision: number;
  colors: Colors;
  styles: Styles;
  compact: boolean;
  opening: OpeningCard | null;
  mutatingIdentityKey: string | null;
  kindLabelFor: (card: AggregatedHomeDesign) => string | null;
  artboardsLabelFor: (card: AggregatedHomeDesign) => string | null;
  meta: (card: AggregatedHomeDesign) => string;
  livingBadgeFor: (card: AggregatedHomeDesign) => { text: string; tone: "ready" | "stale" } | null;
  commentsLabel: (card: AggregatedHomeDesign) => string | null;
  moreLabel: string;
  pinLabel: (pinned: boolean) => string;
  onOpen: (card: AggregatedHomeDesign) => void;
  onTogglePin: (card: AggregatedHomeDesign) => void;
  onOpenMenu: (card: AggregatedHomeDesign) => void;
}) {
  const [measuredWidth, setMeasuredWidth] = useState(0);
  const width = measuredWidth > 0 ? measuredWidth : fallbackWidth;
  const fitColumns = compact && width < 520 ? 1 : Math.max(1, Math.floor((width + GAP) / (CARD_MIN + GAP)));
  const columns = compact ? fitColumns : Math.max(1, Math.min(fitColumns, Math.max(1, cards.length)));
  const rawCardWidth = width > 0 ? Math.floor((width - GAP * (columns - 1)) / columns) : 0;
  const cardWidth = compact ? rawCardWidth : Math.min(CARD_MAX, rawCardWidth);
  return (
    <View
      style={styles.grid}
      onLayout={(event) => {
        const nextW = Math.round(event.nativeEvent.layout.width);
        if (nextW > 0 && nextW !== measuredWidth) setMeasuredWidth(nextW);
      }}
    >
      {cardWidth > 0
        ? cards.map((card, index) => (
            <DesignCard
              key={card.identityKey}
              card={card}
              index={baseIndex + index}
              bridgeRevision={bridgeRevision}
              width={cardWidth}
              compact={compact}
              colors={colors}
              styles={styles}
              openingLabel={opening?.identityKey === card.identityKey ? opening.label : null}
              mutating={mutatingIdentityKey === card.identityKey}
              kindLabel={kindLabelFor(card)}
              artboardsLabel={artboardsLabelFor(card)}
              meta={meta(card)}
              livingBadge={livingBadgeFor(card)}
              commentsBadge={commentsLabel(card)}
              moreLabel={moreLabel}
              pinLabel={pinLabel(card.pinned)}
              onOpen={onOpen}
              onTogglePin={onTogglePin}
              onOpenMenu={onOpenMenu}
            />
          ))
        : null}
    </View>
  );
}

const DesignCard = memo(function DesignCard({
  card,
  index,
  bridgeRevision,
  width,
  compact,
  colors,
  styles,
  openingLabel,
  mutating,
  kindLabel,
  artboardsLabel,
  meta,
  livingBadge,
  commentsBadge,
  moreLabel,
  pinLabel,
  onOpen,
  onTogglePin,
  onOpenMenu,
}: {
  card: AggregatedHomeDesign;
  index: number;
  bridgeRevision: number;
  width: number;
  compact: boolean;
  colors: Colors;
  styles: Styles;
  openingLabel: string | null;
  mutating: boolean;
  kindLabel: string | null;
  artboardsLabel: string | null;
  meta: string;
  livingBadge: { text: string; tone: "ready" | "stale" } | null;
  commentsBadge: string | null;
  moreLabel: string;
  pinLabel: string;
  onOpen: (card: AggregatedHomeDesign) => void;
  onTogglePin: (card: AggregatedHomeDesign) => void;
  onOpenMenu: (card: AggregatedHomeDesign) => void;
}) {
  const [hovered, setHovered] = useState(false);

  const coverToken = card.contentDigest ?? card.coverVersion ?? String(card.updatedAt);
  const copyScope =
    card.source === "remote"
      ? (card.remoteCommit ?? card.repositoryId ?? "")
      : (card.workspaceId ?? card.storageKey ?? "");
  const forceStaticOnly = card.source === "remote";

  const coverRequest =
    card.source === "remote" && card.repositoryId
      ? { repositoryId: card.repositoryId, slug: card.slug }
      : card.workspaceId
        ? { workspaceId: card.workspaceId, slug: card.slug }
        : card.storageKey
          ? { storageKey: card.storageKey, slug: card.slug }
          : null;

  const webCoverKey = computeHomeCoverQueryKey("web", {
    identityKey: card.identityKey,
    ownerServerId: card.ownerServerId,
    source: card.source,
    copyScope,
    coverToken,
    staticOnly: forceStaticOnly,
  });

  const nativeCoverKey = computeHomeCoverQueryKey("native", {
    identityKey: card.identityKey,
    ownerServerId: card.ownerServerId,
    source: card.source,
    copyScope,
    coverToken,
    staticOnly: forceStaticOnly,
  });

  // Wait until an eligible bridge host is registered before issuing cover queries so warm-cache
  // startup never caches an empty cover before peer hosts connect.
  void bridgeRevision;
  const coverBridgeReady =
    hasRegisteredDesignHost(card.ownerServerId) ||
    (card.source === "remote" && card.remoteMirrorServerIds.some((id) => hasRegisteredDesignHost(id)));

  const webCover = useQuery({
    queryKey: webCoverKey,
    queryFn: () => getCoverOnHost(card.ownerServerId, coverRequest!, card.remoteMirrorServerIds),
    enabled: Platform.OS === "web" && card.error === null && coverRequest !== null && coverBridgeReady,
    staleTime: 5 * 60_000,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    // Keep previous cover strictly within the same design, host, source, and copy scope so host/source switches never flash stale covers.
    placeholderData: (previous, previousQuery) =>
      previousQuery?.queryKey?.[1] === card.identityKey &&
      previousQuery?.queryKey?.[2] === card.ownerServerId &&
      previousQuery?.queryKey?.[3] === card.source &&
      previousQuery?.queryKey?.[4] === copyScope
        ? previous
        : undefined,
  });

  const nativeCover = useQuery({
    queryKey: nativeCoverKey,
    queryFn: () => getCoverImageOnHost(card.ownerServerId, coverRequest!, card.remoteMirrorServerIds),
    enabled:
      Platform.OS !== "web" &&
      card.error === null &&
      coverRequest !== null &&
      coverBridgeReady &&
      index < MAX_NATIVE_COVER_FETCH,
    staleTime: 5 * 60_000,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    placeholderData: (previous, previousQuery) =>
      previousQuery?.queryKey?.[1] === card.identityKey &&
      previousQuery?.queryKey?.[2] === card.ownerServerId &&
      previousQuery?.queryKey?.[3] === card.source &&
      previousQuery?.queryKey?.[4] === copyScope
        ? previous
        : undefined,
  });

  const thumbHeight = Math.round(width * THUMB_RATIO);
  const showQuickPin = card.pinned || (!compact && hovered);

  return (
    <View style={{ width, opacity: mutating ? 0.6 : 1 }}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={card.title}
        onPress={() => onOpen(card)}
        onHoverIn={() => setHovered(true)}
        onHoverOut={() => setHovered(false)}
      >
        {(state) => (
          <View style={[styles.thumb, (state as PressState).hovered && styles.thumbHover]}>
            <Thumbnail
              cover={webCover.data?.cover ?? null}
              coverImageUrl={nativeCover.data?.dataUrl ?? null}
              forceStaticOnly={forceStaticOnly}
              width={width - 2}
              height={thumbHeight}
              background={colors.surface2}
              foreground={colors.foreground}
              muted={colors.foregroundMuted}
              border={colors.border}
              kindLabel={kindLabel}
              artboardsLabel={artboardsLabel}
            />
            {openingLabel ? (
              <View testID="home-card-opening" style={styles.openingVeil}>
                <View style={styles.openingVeilTint} />
                <ActivityIndicator size="small" color={colors.foreground} />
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
        )}
      </Pressable>

      <View
        style={styles.cardFooter}
        onPointerEnter={() => setHovered(true)}
        onPointerLeave={() => setHovered(false)}
      >
        <Pressable accessibilityRole="button" onPress={() => onOpen(card)} style={styles.cardTextCol}>
          <Text style={styles.cardTitle} numberOfLines={1}>
            {card.title}
          </Text>
          {openingLabel ? (
            <Text accessibilityLiveRegion="polite" style={styles.cardMeta} numberOfLines={1}>
              {openingLabel}
            </Text>
          ) : card.error ? (
            <Text style={styles.cardMeta} numberOfLines={1}>
              {card.error}
            </Text>
          ) : livingBadge ? (
            <View style={{ flexDirection: "row", alignItems: "center", gap: 5, minWidth: 0 }}>
              <View
                style={{
                  width: 6,
                  height: 6,
                  borderRadius: 3,
                  backgroundColor: livingBadge.tone === "ready" ? colors.accent : colors.statusWarning,
                  flexShrink: 0,
                }}
              />
              <Text
                numberOfLines={1}
                style={{
                  color: livingBadge.tone === "ready" ? colors.accent : colors.statusWarning,
                  fontSize: 12,
                  fontWeight: "600",
                  flexShrink: 0,
                }}
              >
                {livingBadge.text}
              </Text>
              {meta ? (
                <Text style={[styles.cardMeta, { flexShrink: 1 }]} numberOfLines={1}>
                  · {meta}
                </Text>
              ) : null}
            </View>
          ) : (
            <Text style={styles.cardMeta} numberOfLines={1}>
              {meta}
            </Text>
          )}
        </Pressable>

        <View style={styles.cardActions}>
          {showQuickPin ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={pinLabel}
              hitSlop={6}
              disabled={mutating}
              onPress={() => onTogglePin(card)}
              style={(state) => [
                styles.cardIconBtn,
                card.pinned && styles.cardPinBtnActive,
                (state as PressState).hovered && styles.hover,
              ]}
            >
              <Icon
                name="Pin"
                size={13}
                color={card.pinned ? colors.foreground : colors.foregroundMuted}
              />
            </Pressable>
          ) : null}

          <Pressable
            accessibilityRole="button"
            accessibilityLabel={moreLabel}
            hitSlop={6}
            disabled={mutating}
            onPress={() => onOpenMenu(card)}
            style={(state) => [
              styles.cardIconBtn,
              compact && styles.cardIconBtnCompact,
              (state as PressState).hovered && styles.hover,
            ]}
          >
            <Icon name="MoreHorizontal" size={16} color={colors.foregroundMuted} />
          </Pressable>
        </View>
      </View>
    </View>
  );
});

type Styles = ReturnType<typeof makeStyles>;

function makeStyles(colors: Colors, compact: boolean) {
  return {
    screen: { flex: 1, backgroundColor: colors.surface0 },
    listPane: { padding: compact ? 14 : 22, paddingBottom: compact ? 36 : 48 },
    inner: { width: "100%" as const, maxWidth: 1220, alignSelf: "center" as const, gap: compact ? 18 : 22 },
    listHeader: { gap: 10 },
    headerTopRow: {
      flexDirection: "row" as const,
      alignItems: "center" as const,
      justifyContent: "space-between" as const,
      gap: 10,
      flexWrap: "wrap" as const,
    },
    compactUtilityRow: {
      flexDirection: "row" as const,
      alignItems: "center" as const,
      justifyContent: "space-between" as const,
      gap: 8,
    },
    filterBarSlot: { flex: 1, minWidth: 0 },
    categoryStack: { gap: 16 },
    categorySplitRow: {
      flexDirection: "row" as const,
      alignItems: "flex-start" as const,
      gap: 24,
    },
    cardPinBtnActive: {
      backgroundColor: colors.surface1,
      borderWidth: 1,
      borderColor: colors.accent,
    },
    titleRow: { flexDirection: "row" as const, alignItems: "center" as const, gap: 8 },
    archivedHeading: { color: colors.foreground, fontSize: 16, fontWeight: "600" as const },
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
    headerActions: { flexDirection: "row" as const, alignItems: "center" as const, gap: 8 },
    utilityBtn: {
      minHeight: compact ? 34 : 32,
      paddingHorizontal: 11,
      borderRadius: 16,
      borderWidth: 1,
      borderColor: colors.border,
      backgroundColor: colors.surface1,
      flexDirection: "row" as const,
      alignItems: "center" as const,
      gap: 6,
    },
    utilityBtnActive: {
      backgroundColor: colors.foreground,
      borderColor: colors.foreground,
    },
    utilityBtnText: { color: colors.foreground, fontSize: 12, fontWeight: "500" as const },
    utilityBtnTextActive: { color: colors.surface0, fontWeight: "600" as const },
    filters: { flexDirection: "row" as const, gap: 8, paddingVertical: 2 },
    filter: {
      paddingHorizontal: 12,
      minHeight: compact ? 34 : 32,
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
    degradedBar: {
      flexDirection: "row" as const,
      alignItems: "center" as const,
      gap: 8,
      paddingHorizontal: 12,
      paddingVertical: 8,
      borderRadius: 10,
      borderWidth: 1,
      borderColor: colors.border,
      backgroundColor: colors.surface1,
    },
    degradedText: { color: colors.foregroundMuted, fontSize: 12, flex: 1, lineHeight: 17 },
    degradedRetryBtn: {
      paddingHorizontal: 10,
      paddingVertical: 5,
      borderRadius: 8,
      borderWidth: 1,
      borderColor: colors.border,
      backgroundColor: colors.surface0,
    },
    degradedRetryText: { color: colors.foreground, fontSize: 12, fontWeight: "500" as const },
    projectSection: { gap: compact ? 14 : 16 },
    projectHeader: {
      flexDirection: "row" as const,
      alignItems: "center" as const,
      justifyContent: "space-between" as const,
      gap: 10,
      paddingBottom: 8,
      borderBottomWidth: 1,
      borderColor: colors.border,
    },
    projectHeaderLeft: {
      flexDirection: "row" as const,
      alignItems: "center" as const,
      gap: 8,
      flexShrink: 1,
    },
    projectHeading: {
      color: colors.foreground,
      fontSize: compact ? 15 : 16,
      fontWeight: "700" as const,
      flexShrink: 1,
    },
    sectionCountBadge: {
      minWidth: 20,
      height: 19,
      paddingHorizontal: 6,
      borderRadius: 10,
      backgroundColor: colors.surface1,
      alignItems: "center" as const,
      justifyContent: "center" as const,
    },
    sectionCountText: { color: colors.foregroundMuted, fontSize: 11, fontWeight: "600" as const },
    repoCue: {
      flexDirection: "row" as const,
      alignItems: "center" as const,
      gap: 5,
      maxWidth: compact ? 140 : 260,
    },
    repoCueText: { color: colors.foregroundMuted, fontSize: 12 },
    categoryBlock: { gap: 12 },
    categoryHeader: {
      flexDirection: "row" as const,
      alignItems: "center" as const,
      gap: 7,
    },
    categoryDot: { width: 7, height: 7, borderRadius: 4 },
    categoryHeading: {
      color: colors.foregroundMuted,
      fontSize: 12,
      fontWeight: "600" as const,
      letterSpacing: 0.2,
    },
    categoryCount: { color: colors.foregroundMuted, fontSize: 12, opacity: 0.7 },
    hover: { backgroundColor: colors.surface2 },
    disabled: { opacity: 0.45 },
    error: { color: colors.statusDanger, fontSize: 13 },
    emptyBox: {
      marginTop: compact ? 44 : 68,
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
    openingVeil: {
      position: "absolute" as const,
      top: 0,
      right: 0,
      bottom: 0,
      left: 0,
      alignItems: "center" as const,
      justifyContent: "center" as const,
    },
    openingVeilTint: {
      position: "absolute" as const,
      top: 0,
      right: 0,
      bottom: 0,
      left: 0,
      backgroundColor: colors.surface0,
      opacity: 0.7,
    },
    thumbHover: { borderColor: colors.foregroundMuted },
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
    cardFooter: {
      flexDirection: "row" as const,
      alignItems: "flex-start" as const,
      justifyContent: "space-between" as const,
      gap: 6,
      marginTop: 8,
    },
    cardTextCol: { flex: 1, minWidth: 0 },
    cardTitle: { color: colors.foreground, fontSize: 15, fontWeight: "600" as const },
    cardMeta: { color: colors.foregroundMuted, fontSize: 12, marginTop: 2 },
    cardActions: { flexDirection: "row" as const, alignItems: "center" as const, gap: 2, flexShrink: 0 },
    cardIconBtn: {
      width: 30,
      height: 30,
      borderRadius: 8,
      alignItems: "center" as const,
      justifyContent: "center" as const,
    },
    cardIconBtnCompact: { width: 38, height: 38, borderRadius: 10 },
    sheetActionBtn: {
      minHeight: 44,
      paddingHorizontal: 14,
      borderRadius: 10,
      borderWidth: 1,
      borderColor: colors.border,
      backgroundColor: colors.surface1,
      flexDirection: "row" as const,
      alignItems: "center" as const,
      gap: 10,
    },
    sheetActionText: { color: colors.foreground, fontSize: 14, fontWeight: "500" as const },
    sheetActionTextMuted: { color: colors.foregroundMuted, fontSize: 14, fontWeight: "500" as const },
    copiesSection: {
      gap: 6,
      paddingTop: 8,
      borderTopWidth: 1,
      borderColor: colors.border,
    },
    copiesHeading: {
      color: colors.foregroundMuted,
      fontSize: 12,
      fontWeight: "600" as const,
      paddingHorizontal: 2,
    },
    copiesHint: {
      color: colors.foregroundMuted,
      fontSize: 12,
      lineHeight: 17,
      paddingHorizontal: 2,
    },
    copyRowBtn: {
      minHeight: 40,
      paddingHorizontal: 12,
      paddingVertical: 8,
      borderRadius: 10,
      borderWidth: 1,
      borderColor: colors.border,
      backgroundColor: colors.surface1,
      flexDirection: "row" as const,
      alignItems: "center" as const,
      gap: 10,
    },
    copyRowTitle: { color: colors.foreground, fontSize: 13, fontWeight: "500" as const },
    copyRowMeta: { color: colors.foregroundMuted, fontSize: 11, marginTop: 1 },
    syncNoteRow: {
      flexDirection: "row" as const,
      alignItems: "center" as const,
      gap: 6,
      paddingTop: 4,
      paddingHorizontal: 4,
    },
    syncNoteText: { color: colors.foregroundMuted, fontSize: 12, lineHeight: 17, flex: 1 },
  };
}
