import {
  type PluginClientContext,
  type PluginScreenProps,
  type PluginSidebarItemProps,
  useRpc,
  useSettings,
  useTranslation,
} from "@getpaseo/plugin/client";
import { Icon, Modal, ScrollView, SidebarRow, useToast } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { type ComponentType, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, Platform, Pressable, Text, View } from "react-native";
import type { DesignCategory } from "../shared/design";
import {
  getCover,
  getCoverImage,
  type HomeDesign,
  type HomeProject,
  listHome,
  refreshHomeRemote,
  updateHomeDesignState,
} from "../shared/rpc";
import { designCanvasSettings, type PanelPlacement } from "../shared/settings";
import { messages } from "./i18n";
import { PLUGIN_ICON_SVG } from "./icons";
import { livingStaleMeta, type Translate } from "./living-impact";
import {
  type ArchivedSessionPromptInfo,
  createSessionAndOpenDesign,
  openDesignFromHome,
  restoreAndOpenDesign,
} from "./open";
import { PREVIEW_SCREEN_ID } from "./preview";
import { Thumbnail } from "./thumbnail";

export const HOME_SCREEN_ID = "home";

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

interface HomeCard extends HomeDesign {
  projectKey: string;
  projectLabel: string;
  projectActiveWorkspaceId: string | null;
}

interface ProjectSectionView {
  project: HomeProject;
  label: string;
  liveCards: HomeCard[];
  newCards: HomeCard[];
  totalCount: number;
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

function sortCardsPinnedFirst(cards: readonly HomeCard[]): HomeCard[] {
  return [...cards].sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    if (a.pinned && b.pinned && a.pinnedAt !== b.pinnedAt) {
      return (b.pinnedAt ?? 0) - (a.pinnedAt ?? 0);
    }
    return b.updatedAt - a.updatedAt;
  });
}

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
  const toast = useToast();
  const callListHome = useRpc(listHome);
  const callUpdateState = useRpc(updateHomeDesignState);
  const callRefreshRemote = useRpc(refreshHomeRemote);
  const settings = useSettings(designCanvasSettings);
  const placement: PanelPlacement = settings.status === "ready" ? settings.values.defaultPlacement : "explorer";

  const home = useQuery({
    queryKey: ["home"],
    queryFn: () => callListHome({}),
    refetchInterval: 8000,
  });
  const projects = home.data?.projects ?? [];

  const [busyCardId, setBusyCardId] = useState<string | null>(null);
  const [mutatingCardId, setMutatingCardId] = useState<string | null>(null);
  const [refreshingRemote, setRefreshingRemote] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selectedProjectKey, setSelectedProjectKey] = useState<string | null>(null);
  const [showArchived, setShowArchived] = useState(false);
  const [menuCard, setMenuCard] = useState<HomeCard | null>(null);
  const [innerWidth, setInnerWidth] = useState(0);
  const [sessionPrompt, setSessionPrompt] = useState<SessionPrompt | null>(null);
  const [modalAction, setModalAction] = useState<"restore" | "new" | null>(null);
  const [modalError, setModalError] = useState<string | null>(null);

  // One throttled non-blocking remote refresh on mount so Home stays instant while pulling latest cloud state.
  const initialRefreshStarted = useRef(false);
  useEffect(() => {
    if (initialRefreshStarted.current) return;
    initialRefreshStarted.current = true;
    void callRefreshRemote({ force: false })
      .then((res) => {
        if (res.refreshedRepos.length > 0 || res.syncedCatalogs.length > 0) {
          void home.refetch();
        }
      })
      .catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const labelForProject = useCallback(
    (project: HomeProject) => (project.unassigned || !project.project.trim() ? t("homeUnassignedProject") : project.project),
    [t],
  );

  const { archivedCount, activeCount, filterableProjects, sections, visibleCount, hasAnySyncRepo } = useMemo(() => {
    let archivedTotal = 0;
    let activeTotal = 0;
    let syncRepoFound = false;

    const filterProjects: Array<{ projectKey: string; label: string; count: number }> = [];
    const builtSections: ProjectSectionView[] = [];

    for (const project of projects) {
      if (project.repositoryId && (project.syncPolicy === "allowed_private" || project.syncPolicy === "allowed_public" || project.syncPolicy === "blocked_unknown")) {
        syncRepoFound = true;
      }
      const pLabel = labelForProject(project);
      let projVisibleCount = 0;
      const liveCards: HomeCard[] = [];
      const newCards: HomeCard[] = [];

      for (const design of project.designs) {
        if (design.archived) archivedTotal += 1;
        else activeTotal += 1;

        if (design.archived !== showArchived) continue;
        projVisibleCount += 1;
        const card: HomeCard = {
          ...design,
          projectKey: project.projectKey,
          projectLabel: pLabel,
          projectActiveWorkspaceId: project.activeWorkspaceId,
        };
        if (card.category === "live") liveCards.push(card);
        else newCards.push(card);
      }

      if (projVisibleCount > 0) {
        filterProjects.push({ projectKey: project.projectKey, label: pLabel, count: projVisibleCount });
        builtSections.push({
          project,
          label: pLabel,
          liveCards: sortCardsPinnedFirst(liveCards),
          newCards: sortCardsPinnedFirst(newCards),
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
      hasAnySyncRepo: Boolean(home.data?.hasSyncRepos) || syncRepoFound,
    };
  }, [projects, home.data?.hasSyncRepos, labelForProject, showArchived, selectedProjectKey]);

  const activeProjectFilter =
    selectedProjectKey && filterableProjects.some((p) => p.projectKey === selectedProjectKey)
      ? selectedProjectKey
      : null;

  const handleManualRefreshRemote = useCallback(async () => {
    if (refreshingRemote) return;
    setRefreshingRemote(true);
    setError(null);
    try {
      const res = await callRefreshRemote({ force: true });
      await home.refetch();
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
  }, [callRefreshRemote, home, refreshingRemote, t, toast]);

  const mutateCardState = useCallback(
    async (
      card: HomeCard,
      patch: { pinned?: boolean; archived?: boolean; category?: DesignCategory | null },
      successMessage: string,
    ) => {
      if (mutatingCardId) return;
      setMutatingCardId(card.cardId);
      setError(null);
      try {
        await callUpdateState({
          scopeType: card.catalogScopeType,
          scopeId: card.catalogScopeId,
          designId: card.designId,
          slug: card.slug,
          patch,
        });
        setMenuCard(null);
        toast.show(successMessage, { variant: "success" });
        await home.refetch();
      } catch (failure) {
        toast.error(t("error", { error: describe(failure) }));
      } finally {
        setMutatingCardId(null);
      }
    },
    [callUpdateState, home, mutatingCardId, t, toast],
  );

  async function openCard(card: HomeCard) {
    if (busyCardId) return;
    setBusyCardId(card.cardId);
    setError(null);
    if (card.source === "remote") {
      toast.show(t("homePullingDesign"));
    }
    try {
      const result = await openDesignFromHome({
        client,
        navigation,
        source: card.source,
        repositoryId: card.repositoryId,
        designId: card.designId,
        remoteCommit: card.remoteCommit,
        remoteContentDigest: card.remoteContentDigest ?? null,
        preferredWorkspaceId: card.projectActiveWorkspaceId,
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
      } else if (card.source === "remote") {
        void home.refetch();
      }
    } catch (failure) {
      setError(t("error", { error: describe(failure) }));
    } finally {
      setBusyCardId(null);
    }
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

  let nativeCoverBudgetIndex = 0;

  const metaForCard = (card: HomeCard): string => {
    const parts: string[] = [];
    if (card.source === "remote") parts.push(t("homeRemoteBadge"));
    else if (card.contentConflict && card.workspaceName) parts.push(`${card.workspaceName} · ${t("homeConflictCopy")}`);
    const rel = relativeTime(card.updatedAt, now, locale);
    if (rel) parts.push(rel);
    return parts.join(" · ");
  };

  const livingBadgeForCard = (card: HomeCard): { text: string; tone: "ready" | "stale" } | null => {
    if (card.livingCandidateReady) return { text: t("homeLivingReadyShort"), tone: "ready" };
    if (card.livingStatus === "stale") {
      return { text: livingStaleMeta(card, t as unknown as Translate), tone: "stale" };
    }
    return null;
  };

  return (
    <View style={styles.screen}>
      <ScrollView style={{ flex: 1 }} contentContainerStyle={styles.listPane}>
        <View
          style={styles.inner}
          onLayout={(event) => setInnerWidth(event.nativeEvent.layout.width)}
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

          {error ? <Text style={styles.error}>{error}</Text> : null}
          {home.error ? <Text style={styles.error}>{t("error", { error: describe(home.error) })}</Text> : null}

          {home.data && sections.length === 0 ? (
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
                      colors={colors}
                      styles={styles}
                      compact={compact}
                      busyCardId={busyCardId}
                      mutatingCardId={mutatingCardId}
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
                      meta={metaForCard}
                      livingBadgeFor={livingBadgeForCard}
                      commentsLabel={(card) =>
                        card.openComments > 0 ? t("openComments", { count: card.openComments }) : null
                      }
                      remoteBadgeLabel={t("homeRemoteBadge")}
                      moreLabel={t("moreActions")}
                      pinLabel={(pinned) => (pinned ? t("homeUnpin") : t("homePin"))}
                      onOpen={(card) => void openCard(card)}
                      onTogglePin={(card) =>
                        void mutateCardState(
                          card,
                          { pinned: !card.pinned },
                          card.pinned
                            ? t("homeUnpinnedToast", { title: card.title })
                            : t("homePinnedToast", { title: card.title }),
                        )
                      }
                      onOpenMenu={setMenuCard}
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
                      colors={colors}
                      styles={styles}
                      compact={compact}
                      busyCardId={busyCardId}
                      mutatingCardId={mutatingCardId}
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
                      meta={metaForCard}
                      livingBadgeFor={livingBadgeForCard}
                      commentsLabel={(card) =>
                        card.openComments > 0 ? t("openComments", { count: card.openComments }) : null
                      }
                      remoteBadgeLabel={t("homeRemoteBadge")}
                      moreLabel={t("moreActions")}
                      pinLabel={(pinned) => (pinned ? t("homeUnpin") : t("homePin"))}
                      onOpen={(card) => void openCard(card)}
                      onTogglePin={(card) =>
                        void mutateCardState(
                          card,
                          { pinned: !card.pinned },
                          card.pinned
                            ? t("homeUnpinnedToast", { title: card.title })
                            : t("homePinnedToast", { title: card.title }),
                        )
                      }
                      onOpenMenu={setMenuCard}
                    />
                  </View>
                ) : null}
                </View>
              </View>
            );
          })}
        </View>
      </ScrollView>

      {/* Card Organization Action Modal (Pin / Category Switch / Archive) */}
      <Modal
        open={menuCard !== null}
        onOpenChange={(openNow) => {
          if (!openNow && !mutatingCardId) setMenuCard(null);
        }}
        title={menuCard?.title ?? t("homeActionMenuTitle")}
      >
        <Modal.Content>
          {menuCard ? (
            <View style={{ gap: 10 }}>
              <Pressable
                accessibilityRole="button"
                disabled={mutatingCardId !== null}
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
                  mutatingCardId !== null && styles.disabled,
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
                disabled={mutatingCardId !== null}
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
                  mutatingCardId !== null && styles.disabled,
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
                  disabled={mutatingCardId !== null}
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
                    mutatingCardId !== null && styles.disabled,
                    (state as PressState).hovered && styles.hover,
                  ]}
                >
                  <Icon name="RotateCcw" size={15} color={colors.foregroundMuted} />
                  <Text style={styles.sheetActionTextMuted}>{t("homeResetCategoryAuto")}</Text>
                </Pressable>
              ) : null}

              <Pressable
                accessibilityRole="button"
                disabled={mutatingCardId !== null}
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
                  mutatingCardId !== null && styles.disabled,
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

      {/* Archived/Orphaned Workspace Recovery Modal (only shown when the workspace itself is archived) */}
      <Modal
        open={sessionPrompt !== null}
        onOpenChange={(openNow) => {
          if (!openNow && !modalAction) setSessionPrompt(null);
        }}
        title={t("homeWorkspaceArchivedTitle")}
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
  baseIndex,
  colors,
  styles,
  compact,
  busyCardId,
  mutatingCardId,
  kindLabelFor,
  artboardsLabelFor,
  meta,
  livingBadgeFor,
  commentsLabel,
  remoteBadgeLabel,
  moreLabel,
  pinLabel,
  onOpen,
  onTogglePin,
  onOpenMenu,
}: {
  cards: HomeCard[];
  baseIndex: number;
  colors: Colors;
  styles: Styles;
  compact: boolean;
  busyCardId: string | null;
  mutatingCardId: string | null;
  kindLabelFor: (card: HomeCard) => string | null;
  artboardsLabelFor: (card: HomeCard) => string | null;
  meta: (card: HomeCard) => string;
  livingBadgeFor: (card: HomeCard) => { text: string; tone: "ready" | "stale" } | null;
  commentsLabel: (card: HomeCard) => string | null;
  remoteBadgeLabel: string;
  moreLabel: string;
  pinLabel: (pinned: boolean) => string;
  onOpen: (card: HomeCard) => void;
  onTogglePin: (card: HomeCard) => void;
  onOpenMenu: (card: HomeCard) => void;
}) {
  const [width, setWidth] = useState(0);
  const fitColumns = compact && width < 520 ? 1 : Math.max(1, Math.floor((width + GAP) / (CARD_MIN + GAP)));
  const columns = compact ? fitColumns : Math.max(1, Math.min(fitColumns, Math.max(1, cards.length)));
  const rawCardWidth = width > 0 ? Math.floor((width - GAP * (columns - 1)) / columns) : 0;
  const cardWidth = compact ? rawCardWidth : Math.min(CARD_MAX, rawCardWidth);
  return (
    <View style={styles.grid} onLayout={(event) => setWidth(event.nativeEvent.layout.width)}>
      {cardWidth > 0
        ? cards.map((card, index) => (
            <DesignCard
              key={card.cardId}
              card={card}
              index={baseIndex + index}
              width={cardWidth}
              compact={compact}
              colors={colors}
              styles={styles}
              opening={busyCardId === card.cardId}
              mutating={mutatingCardId === card.cardId}
              kindLabel={kindLabelFor(card)}
              artboardsLabel={artboardsLabelFor(card)}
              meta={meta(card)}
              livingBadge={livingBadgeFor(card)}
              commentsBadge={commentsLabel(card)}
              remoteBadgeLabel={remoteBadgeLabel}
              moreLabel={moreLabel}
              pinLabel={pinLabel(card.pinned)}
              onOpen={() => onOpen(card)}
              onTogglePin={() => onTogglePin(card)}
              onOpenMenu={() => onOpenMenu(card)}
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
  compact,
  colors,
  styles,
  opening,
  mutating,
  kindLabel,
  artboardsLabel,
  meta,
  livingBadge,
  commentsBadge,
  remoteBadgeLabel,
  moreLabel,
  pinLabel,
  onOpen,
  onTogglePin,
  onOpenMenu,
}: {
  card: HomeCard;
  index: number;
  width: number;
  compact: boolean;
  colors: Colors;
  styles: Styles;
  opening: boolean;
  mutating: boolean;
  kindLabel: string | null;
  artboardsLabel: string | null;
  meta: string;
  livingBadge: { text: string; tone: "ready" | "stale" } | null;
  commentsBadge: string | null;
  remoteBadgeLabel: string;
  moreLabel: string;
  pinLabel: string;
  onOpen: () => void;
  onTogglePin: () => void;
  onOpenMenu: () => void;
}) {
  const callGetCover = useRpc(getCover);
  const callGetCoverImage = useRpc(getCoverImage);
  const [hovered, setHovered] = useState(false);

  const coverKey = card.coverVersion ?? String(card.updatedAt);
  const coverRequest =
    card.source === "remote" && card.repositoryId
      ? { repositoryId: card.repositoryId, slug: card.slug }
      : card.workspaceId
        ? { workspaceId: card.workspaceId, slug: card.slug }
        : card.storageKey
          ? { storageKey: card.storageKey, slug: card.slug }
          : null;

  // Query key includes exact cardId (source + workspace/storage/repo + slug) + version so worktree switches never leak stale covers (H8).
  const webCover = useQuery({
    queryKey: ["cover", card.cardId, coverKey],
    queryFn: () => callGetCover(coverRequest!),
    enabled: Platform.OS === "web" && card.error === null && coverRequest !== null,
    staleTime: 5 * 60_000,
    placeholderData: (previous) => previous,
  });

  const nativeCover = useQuery({
    queryKey: ["cover-image", card.cardId, coverKey],
    queryFn: () => callGetCoverImage(coverRequest!),
    enabled: Platform.OS !== "web" && card.error === null && coverRequest !== null && index < MAX_NATIVE_COVER_FETCH,
    staleTime: 5 * 60_000,
    placeholderData: (previous) => previous,
  });

  const thumbHeight = Math.round(width * THUMB_RATIO);
  const showQuickPin = card.pinned || (!compact && hovered);

  return (
    <View style={{ width, opacity: opening || mutating ? 0.6 : 1 }}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={card.title}
        onPress={onOpen}
        onHoverIn={() => setHovered(true)}
        onHoverOut={() => setHovered(false)}
      >
        {(state) => (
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

            {/* Keep thumbnail top corners 100% unobstructed (zero archive badges or overlapping stickers). */}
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
        <Pressable accessibilityRole="button" onPress={onOpen} style={styles.cardTextCol}>
          <Text style={styles.cardTitle} numberOfLines={1}>
            {card.title}
          </Text>
          {card.error ? (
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
              onPress={onTogglePin}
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
            onPress={onOpenMenu}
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
}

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
    primaryHover: { opacity: 0.9 },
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
    thumbHover: { borderColor: colors.foregroundMuted },
    thumbTopLeft: {
      position: "absolute" as const,
      left: 8,
      top: 8,
      flexDirection: "row" as const,
      alignItems: "center" as const,
      gap: 5,
    },
    pinPill: {
      width: 22,
      height: 22,
      borderRadius: 11,
      backgroundColor: colors.surface1,
      borderWidth: 1,
      borderColor: colors.border,
      alignItems: "center" as const,
      justifyContent: "center" as const,
    },
    remotePill: {
      flexDirection: "row" as const,
      alignItems: "center" as const,
      gap: 4,
      paddingHorizontal: 7,
      height: 22,
      borderRadius: 11,
      backgroundColor: colors.surface1,
      borderWidth: 1,
      borderColor: colors.border,
    },
    remotePillText: { color: colors.foregroundMuted, fontSize: 11, fontWeight: "500" as const },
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
    syncNoteRow: {
      flexDirection: "row" as const,
      alignItems: "center" as const,
      gap: 6,
      paddingTop: 4,
      paddingHorizontal: 4,
    },
    syncNoteText: { color: colors.foregroundMuted, fontSize: 12, lineHeight: 17, flex: 1 },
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
