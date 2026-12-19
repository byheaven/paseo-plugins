import {
  type PluginClientContext,
  type PluginScreenProps,
  type PluginSidebarItemProps,
  usePaseo,
  useRpc,
  useSettings,
  useTranslation,
} from "@getpaseo/plugin/client";
import { Icon, Modal, SidebarRow, useToast } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { type ComponentType, useEffect, useMemo, useRef, useState } from "react";
import { Platform, Pressable, ScrollView, Text, TextInput, View } from "react-native";
import type { DesignKind } from "../shared/design";
import { getCover, type HomeDesign, type HomeProject, importDesign, initCanvas, listHome } from "../shared/rpc";
import { designCanvasSettings, type PanelPlacement } from "../shared/settings";
import { messages } from "./i18n";
import { PLUGIN_ICON_SVG } from "./icons";
import {
  type ArchivedSessionPromptInfo,
  createDesign,
  createSessionAndOpenDesign,
  openDesignFromHome,
  restoreAndOpenDesign,
} from "./open";
import { PREVIEW_SCREEN_ID } from "./preview";
import { Thumbnail } from "./thumbnail";
import { canPickFiles, fileToBase64, pickZip, watchFileDrops } from "./web/files";

export const HOME_SCREEN_ID = "home";

type Tab = "prototype" | "other";
type Fidelity = "wireframe" | "high";
const TABS: Tab[] = ["prototype", "other"];
const CARD_MIN = 230;
const GAP = 20;
const THUMB_RATIO = 10 / 16;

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
  const paseo = usePaseo();
  const { t, locale } = useTranslation(messages);
  const callListHome = useRpc(listHome);
  const callInitCanvas = useRpc(initCanvas);
  const callImportDesign = useRpc(importDesign);
  const toast = useToast();
  const settings = useSettings(designCanvasSettings);
  const placement: PanelPlacement = settings.status === "ready" ? settings.values.defaultPlacement : "explorer";

  const home = useQuery({
    queryKey: ["home"],
    queryFn: () => callListHome({}),
    refetchInterval: 8000,
  });
  const projects = home.data?.projects ?? [];
  const activeProjects = useMemo(() => projects.filter((p) => !p.orphaned && p.workspaceId), [projects]);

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

  const [tab, setTab] = useState<Tab>("prototype");
  const [fidelity, setFidelity] = useState<Fidelity>("high");
  const kind: DesignKind = tab === "prototype" ? (fidelity === "wireframe" ? "wireframe" : "prototype") : tab;
  const [brief, setBrief] = useState("");
  const [picked, setPicked] = useState<string | null>(null);
  const [picking, setPicking] = useState(false);
  const [query, setQuery] = useState("");
  const [adding, setAdding] = useState(false);
  const [dropping, setDropping] = useState(false);
  const menuOpen = picking || adding;
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<string | null>(null);
  const [sessionPrompt, setSessionPrompt] = useState<SessionPrompt | null>(null);
  const [modalAction, setModalAction] = useState<"restore" | "new" | null>(null);
  const [modalError, setModalError] = useState<string | null>(null);

  const target =
    activeProjects.find((project) => project.workspaceId === picked) ??
    activeProjects.find((project) => project.workspaceId === cards.find((c) => c.workspaceId)?.workspaceId) ??
    activeProjects[0] ??
    null;
  const designed = projects.filter((project) => project.designs.length > 0);
  const shown = filter ? cards.filter((card) => card.projectKey === filter) : cards;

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

  function create() {
    const text = brief.trim();
    if (!text || !target?.workspaceId) return;
    const targetWorkspaceId = target.workspaceId;
    void run("create", async () => {
      await createDesign({
        client,
        paseo,
        navigation,
        initCanvas: () => callInitCanvas({ workspaceId: targetWorkspaceId }),
        workspaceId: targetWorkspaceId,
        known: target.designs.map((design) => design.slug),
        kind,
        brief: text,
        placement,
      });
      setBrief("");
      void home.refetch();
    });
  }

  async function importZip(dropped?: File | null) {
    if (!target?.workspaceId || busy) return;
    if (dropped === null) {
      setError(t("dropZipOnly"));
      return;
    }
    const file = dropped ?? (await pickZip());
    if (!file) return;
    const targetWorkspaceId = target.workspaceId;
    const targetDirectory = target.directory;
    const targetStorageKey = target.storageKey;
    void run("import", async () => {
      const { slug, title, kept } = await callImportDesign({
        workspaceId: targetWorkspaceId,
        base64: await fileToBase64(file),
      });
      toast.show(kept.length ? t("designImportedKept", { title, files: kept.join(", ") }) : t("designImported", { title }));
      void home.refetch();
      await openDesignFromHome({
        client,
        navigation,
        workspaceId: targetWorkspaceId,
        storageKey: targetStorageKey,
        directory: targetDirectory,
        slug,
        placement,
      });
    });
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
      });
      if (result.kind === "archived") {
        setModalError(null);
        setSessionPrompt({ kind: "archived", info: result.info });
      } else if (result.kind === "orphaned") {
        setModalError(null);
        setSessionPrompt({ kind: "orphaned", storageKey: result.storageKey, directory: result.directory, slug: result.slug });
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
              directory: sessionPrompt.info.directory,
              slug: sessionPrompt.info.slug,
            }
          : {
              workspaceId: null,
              storageKey: sessionPrompt.storageKey,
              directory: sessionPrompt.directory,
              slug: sessionPrompt.slug,
            };
      await createSessionAndOpenDesign({
        client,
        navigation,
        ...input,
        placement,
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

  const screenRef = useRef<View>(null);
  const importRef = useRef(importZip);
  importRef.current = importZip;
  useEffect(() => {
    const host = screenRef.current as unknown as HTMLElement | null;
    if (!canPickFiles || !host?.addEventListener) return;
    return watchFileDrops(host, {
      enter: () => setDropping(true),
      leave: () => setDropping(false),
      drop: (file) => void importRef.current(file),
    });
  }, []);
  const now = Date.now();

  const canCreate = brief.trim() !== "" && target !== null && busy === null;
  const newDesign = (
    <View style={[styles.newColumn, menuOpen && styles.raised]}>
      <View style={[styles.card, menuOpen && styles.raised]}>
        <View style={styles.tabs} accessibilityRole="tablist">
          {TABS.map((option) => {
            const on = option === tab;
            return (
              <Pressable
                key={option}
                accessibilityRole="tab"
                accessibilityState={{ selected: on }}
                onPress={() => setTab(option)}
                style={(state) => [styles.tab, on && styles.tabOn, !on && (state as PressState).hovered && styles.tabHover]}
              >
                <Text style={[styles.tabText, on && styles.tabTextOn]}>{t(`kind_${option}`)}</Text>
              </Pressable>
            );
          })}
        </View>

        <View style={styles.cardBody}>
          {tab === "prototype" ? (
            <View style={styles.fidelities} accessibilityRole="radiogroup">
              {(["wireframe", "high"] as const).map((option) => {
                const on = option === fidelity;
                return (
                  <Pressable
                    key={option}
                    accessibilityRole="radio"
                    accessibilityState={{ selected: on }}
                    onPress={() => setFidelity(option)}
                    style={(state) => [styles.fidelity, on && styles.fidelityOn, !on && (state as PressState).hovered && styles.fidelityHover]}
                  >
                    <FidelityPreview kind={option} colors={colors} />
                    <Text style={[styles.fidelityText, on && styles.fidelityTextOn]}>
                      {t(option === "high" ? "highFidelity" : "kind_wireframe")}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          ) : null}

          <View style={[styles.composer, menuOpen && styles.composerRaised]}>
            <TextInput
              value={brief}
              onChangeText={setBrief}
              multiline
              placeholder={t("briefPlaceholder")}
              placeholderTextColor={colors.foregroundMuted}
              accessibilityLabel={t("briefPlaceholder")}
              style={styles.brief}
              onKeyPress={(event) => {
                const key = event.nativeEvent as { key: string; metaKey?: boolean; ctrlKey?: boolean };
                if (key.key === "Enter" && (key.metaKey || key.ctrlKey)) create();
              }}
            />
            <View style={styles.composerBar}>
              <View style={styles.barLeft}>
                {canPickFiles ? (
                  <View>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={t("add")}
                      disabled={busy !== null}
                      onPress={() => setAdding((value) => !value)}
                      style={(state) => [styles.plus, ((state as PressState).hovered || adding) && styles.hover]}
                    >
                      <Icon name={busy === "import" ? "Loader" : "Plus"} size={16} color={colors.foregroundMuted} />
                    </Pressable>
                    {adding ? (
                      <>
                        <Pressable accessibilityLabel={t("close")} onPress={() => setAdding(false)} style={styles.backdrop} />
                        <View style={[styles.popover, styles.popoverNarrow]}>
                          <View style={{ padding: 4 }}>
                            <Pressable
                              accessibilityRole="menuitem"
                              disabled={!target}
                              onPress={() => {
                                setAdding(false);
                                void importZip();
                              }}
                              style={(state) => [styles.option, (state as PressState).hovered && styles.hover]}
                            >
                              <Icon name="Upload" size={14} color={colors.foregroundMuted} />
                              <Text style={styles.optionText} numberOfLines={1}>
                                {t("importDesign")}
                              </Text>
                            </Pressable>
                          </View>
                        </View>
                      </>
                    ) : null}
                  </View>
                ) : null}
                <View style={styles.anchor}>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={t("project")}
                    disabled={activeProjects.length === 0}
                    onPress={() => {
                      setQuery("");
                      setPicking((value) => !value);
                    }}
                    style={(state) => [styles.chip, ((state as PressState).hovered || picking) && styles.hover]}
                  >
                    <Icon name="Folder" size={14} color={colors.foregroundMuted} />
                    <Text style={styles.chipText} numberOfLines={1}>
                      {target ? target.project : home.isLoading ? "…" : t("noProjects")}
                    </Text>
                    <Icon name="ChevronDown" size={13} color={colors.foregroundMuted} />
                  </Pressable>
                  {picking ? (
                    <>
                      <Pressable accessibilityLabel={t("close")} onPress={() => setPicking(false)} style={styles.backdrop} />
                      <View style={styles.popover}>
                        {activeProjects.length > 6 ? (
                          <TextInput
                            value={query}
                            onChangeText={setQuery}
                            autoFocus
                            placeholder={t("searchProjects")}
                            placeholderTextColor={colors.foregroundMuted}
                            style={styles.search}
                          />
                        ) : null}
                        <ScrollView style={{ maxHeight: 280 }} contentContainerStyle={{ padding: 4 }}>
                          {activeProjects
                            .filter(
                              (project) =>
                                !query.trim() || projectLabel(project).toLowerCase().includes(query.trim().toLowerCase()),
                            )
                            .map((project) => {
                              const on = project === target;
                              return (
                                <Pressable
                                  key={project.workspaceId!}
                                  accessibilityRole="menuitem"
                                  onPress={() => {
                                    setPicked(project.workspaceId);
                                    setPicking(false);
                                  }}
                                  style={(state) => [styles.option, (state as PressState).hovered && styles.hover]}
                                >
                                  <Text style={styles.optionText} numberOfLines={1}>
                                    {project.project}
                                    {project.workspace !== project.project ? (
                                      <Text style={styles.optionMuted}>{`  ${project.workspace}`}</Text>
                                    ) : null}
                                  </Text>
                                  {on ? <Icon name="Check" size={14} color={colors.foreground} /> : null}
                                </Pressable>
                              );
                            })}
                        </ScrollView>
                      </View>
                    </>
                  ) : null}
                </View>
              </View>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t("create")}
                disabled={!canCreate}
                onPress={create}
                style={(state) => [
                  styles.send,
                  !canCreate && styles.sendOff,
                  canCreate && (state as PressState).hovered && styles.createHover,
                ]}
              >
                <Icon
                  name={busy === "create" ? "Loader" : "ArrowUp"}
                  size={16}
                  color={canCreate || busy === "create" ? colors.accentForeground : colors.foregroundMuted}
                />
              </Pressable>
            </View>
          </View>
        </View>
      </View>

      {error ? <Text style={styles.error}>{error}</Text> : null}
    </View>
  );

  const modalStorageKey =
    sessionPrompt?.kind === "archived"
      ? sessionPrompt.info.storageKey
      : sessionPrompt?.kind === "orphaned"
        ? sessionPrompt.storageKey
        : null;

  return (
    <View ref={screenRef} style={styles.screen}>
      {dropping ? (
        <View pointerEvents="none" style={styles.dropOverlay}>
          <Icon name="Upload" size={22} color={colors.foreground} />
          <Text style={styles.dropText}>{target ? target.project : ""}</Text>
        </View>
      ) : null}
      {compact ? null : newDesign}
      <ScrollView style={{ flex: 1 }} contentContainerStyle={styles.listPane}>
        {compact ? newDesign : null}
        <View style={styles.listHeader}>
          <Text style={styles.heading}>{t("recent")}</Text>
          {designed.length > 1 ? (
            <View style={styles.filters}>
              {[null, ...designed.map((project) => projectKey(project))].map((id) => {
                const on = filter === id;
                const project = designed.find((candidate) => projectKey(candidate) === id);
                return (
                  <Pressable
                    key={id ?? "all"}
                    onPress={() => setFilter(id)}
                    style={(state) => [styles.filter, on && styles.kindOn, !on && (state as PressState).hovered && styles.hover]}
                  >
                    <Text style={[styles.kindText, on && styles.kindTextOn]} numberOfLines={1}>
                      {project ? projectLabel(project) : t("allProjects")}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          ) : null}
        </View>
        {home.error ? <Text style={styles.error}>{t("error", { error: describe(home.error) })}</Text> : null}
        {home.data && shown.length === 0 ? <Text style={styles.muted}>{t("emptyTitle")}</Text> : null}
        <Grid
          cards={shown}
          colors={colors}
          styles={styles}
          busy={busy}
          badgeFor={(card) =>
            card.orphaned ? t("orphanedBadge") : card.agentArchived ? t("agentArchivedBadge") : null
          }
          meta={(card) => {
            const parts = [card.where, relativeTime(card.updatedAt, now, locale)];
            if (card.openComments > 0) parts.push(t("openComments", { count: card.openComments }));
            return parts.join(" · ");
          }}
          onOpen={open}
        />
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
                  (state as PressState).hovered && styles.createHover,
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

function FidelityPreview({ kind, colors }: { kind: Fidelity; colors: Colors }) {
  const wire = kind === "wireframe";
  const block = (style: object) =>
    wire ? { borderWidth: 1, borderColor: colors.foregroundMuted, borderStyle: "dashed" as const, ...style } : style;
  return (
    <View style={{ height: 58, borderRadius: 6, padding: 7, gap: 5, backgroundColor: colors.surface0, overflow: "hidden" }}>
      <View style={[{ height: 8, borderRadius: 2 }, block({ backgroundColor: wire ? "transparent" : colors.accent, width: "60%" })]} />
      <View style={{ flexDirection: "row", gap: 5, flex: 1 }}>
        <View style={[{ flex: 1, borderRadius: 3 }, block({ backgroundColor: wire ? "transparent" : colors.surface2 })]} />
        <View style={{ flex: 1, gap: 4 }}>
          <View style={[{ height: 4, borderRadius: 2 }, block({ backgroundColor: wire ? "transparent" : colors.foregroundMuted })]} />
          <View style={[{ height: 4, width: "70%", borderRadius: 2 }, block({ backgroundColor: wire ? "transparent" : colors.border })]} />
          <View style={[{ height: 9, width: "55%", marginTop: "auto", borderRadius: 3 }, block({ backgroundColor: wire ? "transparent" : colors.accent })]} />
        </View>
      </View>
    </View>
  );
}

function Grid({
  cards,
  colors,
  styles,
  busy,
  badgeFor,
  meta,
  onOpen,
}: {
  cards: Card[];
  colors: Colors;
  styles: Styles;
  busy: string | null;
  badgeFor: (card: Card) => string | null;
  meta: (card: Card) => string;
  onOpen: (card: Card) => void;
}) {
  const [width, setWidth] = useState(0);
  const columns = Math.max(1, Math.floor((width + GAP) / (CARD_MIN + GAP)));
  const cardWidth = width > 0 ? Math.floor((width - GAP * (columns - 1)) / columns) : 0;
  return (
    <View style={styles.grid} onLayout={(event) => setWidth(event.nativeEvent.layout.width)}>
      {cardWidth > 0
        ? cards.map((card) => (
            <DesignCard
              key={`${card.projectKey}/${card.slug}`}
              card={card}
              width={cardWidth}
              colors={colors}
              styles={styles}
              opening={busy === `${card.projectKey}/${card.slug}`}
              badge={badgeFor(card)}
              meta={meta(card)}
              onOpen={() => onOpen(card)}
            />
          ))
        : null}
    </View>
  );
}

function DesignCard({
  card,
  width,
  colors,
  styles,
  opening,
  badge,
  meta,
  onOpen,
}: {
  card: Card;
  width: number;
  colors: Colors;
  styles: Styles;
  opening: boolean;
  badge: string | null;
  meta: string;
  onOpen: () => void;
}) {
  const callGetCover = useRpc(getCover);
  const cover = useQuery({
    queryKey: ["cover", card.projectKey, card.slug, card.updatedAt],
    queryFn: () =>
      callGetCover(
        card.workspaceId
          ? { workspaceId: card.workspaceId, slug: card.slug }
          : { storageKey: card.storageKey!, slug: card.slug },
      ),
    enabled: Platform.OS === "web" && card.error === null && Boolean(card.workspaceId || card.storageKey),
    staleTime: Infinity,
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
            <Thumbnail cover={cover.data?.cover ?? null} width={width - 2} height={thumbHeight} background={colors.surface2} />
            {badge ? (
              <View style={styles.cardBadge}>
                <Text style={styles.cardBadgeText} numberOfLines={1}>
                  {badge}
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
    screen: { flex: 1, flexDirection: "row" as const, backgroundColor: colors.surface0 },
    newColumn: {
      width: compact ? undefined : 340,
      padding: compact ? 0 : 24,
      paddingBottom: compact ? 8 : 24,
      gap: 10,
      borderRightWidth: compact ? 0 : 1,
      borderColor: colors.border,
    },
    card: { borderRadius: 12, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1 },
    tabs: { flexDirection: "row" as const, borderBottomWidth: 1, borderColor: colors.border, paddingHorizontal: 6 },
    tab: { flex: 1, height: 40, alignItems: "center" as const, justifyContent: "center" as const, borderBottomWidth: 2, borderColor: "transparent", marginBottom: -1 },
    tabOn: { borderColor: colors.foreground },
    tabHover: { borderColor: colors.border },
    tabText: { color: colors.foregroundMuted, fontSize: 13, fontWeight: "500" as const },
    tabTextOn: { color: colors.foreground },
    cardBody: { padding: 12, gap: 10 },
    fidelities: { flexDirection: "row" as const, gap: 8 },
    fidelity: { flex: 1, padding: 6, gap: 6, borderRadius: 9, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1 },
    fidelityOn: { borderColor: colors.foreground, borderWidth: 1.5, padding: 5.5 },
    fidelityHover: { borderColor: colors.foregroundMuted },
    fidelityText: { color: colors.foregroundMuted, fontSize: 12, textAlign: "center" as const, paddingBottom: 2 },
    fidelityTextOn: { color: colors.foreground, fontWeight: "500" as const },
    listPane: { padding: compact ? 16 : 24, gap: 16 },
    heading: { color: colors.foreground, fontSize: 17, fontWeight: "600" as const },
    muted: { color: colors.foregroundMuted, fontSize: 13 },
    kindOn: { backgroundColor: colors.foreground, borderColor: colors.foreground },
    kindText: { color: colors.foreground, fontSize: 13 },
    kindTextOn: { color: colors.surface0 },
    hover: { backgroundColor: colors.surface2 },
    composer: { borderRadius: 12, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface0 },
    composerRaised: { zIndex: 20 },
    raised: { zIndex: 10 },
    composerBar: { flexDirection: "row" as const, alignItems: "center" as const, justifyContent: "space-between" as const, padding: 6, paddingTop: 0 },
    anchor: { flexShrink: 1, minWidth: 0 },
    barLeft: { flexDirection: "row" as const, alignItems: "center" as const, gap: 2, flexShrink: 1, minWidth: 0 },
    plus: { width: 28, height: 28, borderRadius: 8, alignItems: "center" as const, justifyContent: "center" as const },
    popoverNarrow: { width: 200 },
    dropOverlay: {
      position: "absolute" as const,
      top: 8,
      left: 8,
      right: 8,
      bottom: 8,
      zIndex: 50,
      borderRadius: 14,
      borderWidth: 2,
      borderStyle: "dashed" as const,
      borderColor: colors.accent,
      backgroundColor: colors.surface0,
      alignItems: "center" as const,
      justifyContent: "center" as const,
      gap: 8,
    },
    dropText: { color: colors.foreground, fontSize: 14, fontWeight: "500" as const },
    chip: {
      flexDirection: "row" as const,
      alignItems: "center" as const,
      gap: 6,
      height: 28,
      paddingHorizontal: 8,
      borderRadius: 8,
      maxWidth: 200,
    },
    chipText: { flexShrink: 1, color: colors.foregroundMuted, fontSize: 13 },
    backdrop: { position: "absolute" as const, top: -3000, left: -3000, right: -3000, bottom: -3000, zIndex: 20 },
    popover: {
      position: "absolute" as const,
      top: 32,
      left: 0,
      zIndex: 21,
      width: 264,
      borderRadius: 12,
      borderWidth: 1,
      borderColor: colors.border,
      backgroundColor: colors.surface1,
      shadowColor: "#000",
      shadowOpacity: 0.16,
      shadowRadius: 18,
      shadowOffset: { width: 0, height: 8 },
      elevation: 8,
    },
    search: {
      height: 34,
      margin: 4,
      marginBottom: 0,
      paddingHorizontal: 10,
      borderRadius: 8,
      backgroundColor: colors.surface0,
      color: colors.foreground,
      fontSize: 13,
    },
    option: { height: 32, flexDirection: "row" as const, alignItems: "center" as const, gap: 8, paddingHorizontal: 10, borderRadius: 7 },
    optionText: { flex: 1, color: colors.foreground, fontSize: 13 },
    optionMuted: { color: colors.foregroundMuted },
    brief: {
      minHeight: compact ? 72 : 92,
      paddingHorizontal: 12,
      paddingTop: 10,
      paddingBottom: 6,
      borderWidth: 0,
      outlineWidth: 0,
      color: colors.foreground,
      fontSize: 14,
      lineHeight: 20,
      textAlignVertical: "top" as const,
    },
    send: { width: 30, height: 30, borderRadius: 15, alignItems: "center" as const, justifyContent: "center" as const, backgroundColor: colors.accent },
    sendOff: { backgroundColor: colors.surface2 },
    createHover: { opacity: 0.9 },
    disabled: { opacity: 0.45 },
    error: { color: colors.statusDanger, fontSize: 13 },
    listHeader: { gap: 10 },
    filters: { flexDirection: "row" as const, flexWrap: "wrap" as const, gap: 6 },
    filter: { paddingHorizontal: 10, height: 26, justifyContent: "center" as const, borderRadius: 13, borderWidth: 1, borderColor: colors.border, maxWidth: 260 },
    grid: { flexDirection: "row" as const, flexWrap: "wrap" as const, gap: GAP },
    thumb: { position: "relative" as const, borderRadius: 10, borderWidth: 1, borderColor: colors.border, overflow: "hidden" as const, backgroundColor: colors.surface2 },
    thumbHover: { borderColor: colors.foregroundMuted },
    cardBadge: {
      position: "absolute" as const,
      right: 8,
      top: 8,
      paddingHorizontal: 7,
      paddingVertical: 3,
      borderRadius: 6,
      backgroundColor: colors.surface1,
      borderWidth: 1,
      borderColor: colors.border,
    },
    cardBadgeText: { color: colors.foregroundMuted, fontSize: 11, fontWeight: "500" as const },
    cardTitle: { color: colors.foreground, fontSize: 14, fontWeight: "500" as const, marginTop: 8 },
    cardMeta: { color: colors.foregroundMuted, fontSize: 12, marginTop: 2 },
    modalActions: { gap: 8, marginTop: 8 },
    modalPrimary: {
      height: 38,
      borderRadius: 8,
      backgroundColor: colors.accent,
      alignItems: "center" as const,
      justifyContent: "center" as const,
      paddingHorizontal: 14,
    },
    modalPrimaryText: { color: colors.accentForeground, fontSize: 14, fontWeight: "600" as const },
    modalSecondary: {
      height: 38,
      borderRadius: 8,
      borderWidth: 1,
      borderColor: colors.border,
      backgroundColor: colors.surface1,
      alignItems: "center" as const,
      justifyContent: "center" as const,
      paddingHorizontal: 14,
    },
    modalSecondaryText: { color: colors.foreground, fontSize: 14, fontWeight: "500" as const },
    modalGhost: {
      height: 34,
      borderRadius: 8,
      alignItems: "center" as const,
      justifyContent: "center" as const,
      paddingHorizontal: 14,
    },
    modalGhostText: { color: colors.foregroundMuted, fontSize: 13 },
  };
}
