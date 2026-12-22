import {
  type Anchor,
  type AnchorRegion,
  type Comment,
  type CommentStatus,
  isOpen,
  type MoveStyle,
  type TextTarget,
} from "../../shared/design";
import { applyTweaksPrompt, buildStableMessageId, commentsPrompt, tweaksPrompt } from "../../shared/prompts";
import type {
  ArtboardView,
  DesignSummary,
  DesignSyncItem,
  DesignView,
  LaunchModelOption,
  LaunchModelProviderGroup,
  LivingCheckItem,
  RepoPolicyStatus,
  SyncDesignOutcome,
  WorkspaceAgentSummary,
} from "../../shared/rpc";
import {
  type CanvasMode,
  type FromRuntime,
  fromRuntimeSchema,
  type LayerNode,
  type Picked,
  type Pin,
  PROTOCOL_MARK,
  type RuntimeCommand,
  type Selection,
} from "../../shared/runtime-protocol";
import {
  checkValue,
  effectiveValue,
  formatValue,
  overrides,
  prune,
  type Tweak,
  type TweakValue,
  type TweakValues,
  usesVariable,
} from "../../shared/tweaks";
import { icon, type IconName } from "../icons";
import { resolveEffectiveTargetAgent } from "../layout-helper";
import {
  hasLivingTracking,
  type LivingApi,
  livingBar,
  type LivingBar,
  livingBarText,
  LivingImpactController,
  type LivingNotice,
  livingNoticeText,
  staleArtboardIds,
  type Translate,
} from "../living-impact";
import {
  downloadBase64File,
  extractClipboardImage,
  fileToBase64,
  inferImageMime,
  isImageFile,
  pickImage,
} from "./files";
import {
  bounds,
  centerOn,
  DEFAULT_PAGE_HEIGHT,
  fitView,
  layoutBoards,
  MAX_PAGE_HEIGHT,
  type Placed,
  stepZoom,
  type View,
  zoomAt,
} from "./layout";
import { createLivingPanel } from "./living-panel";
import { buildSrcdoc } from "./runtime";
import { applyTheme, CANVAS_CSS, type ThemeColors } from "./styles";

export type { Translate } from "../living-impact";
export type AgentStatus = "initializing" | "idle" | "running" | "error" | "closed" | null;

export interface DesignList {
  initialized: boolean;
  storagePath?: string;
  workspaceId?: string | null;
  storageKey?: string | null;
  projectId?: string | null;
  project?: string | null;
  repositoryId?: string | null;
  readOnly?: boolean;
  designs: DesignSummary[];
  version: string;
}

export interface CatalogDesignEntry {
  cardId: string;
  slug: string;
  designId: string | null;
  title: string;
  source: "local" | "remote";
  projectKey: string;
  projectLabel: string;
  projectActiveWorkspaceId: string | null;
  isCurrentProject: boolean;
  isCurrentStorage: boolean;
  workspaceId: string | null;
  storageKey: string | null;
  directory: string | null;
  workspaceName: string | null;
  repositoryId: string | null;
  remoteCommit: string | null;
  remoteContentDigest: string | null;
  pinned: boolean;
  archived: boolean;
  artboards: number;
  openComments: number;
  contentConflict?: boolean;
  error: string | null;
}

export interface CatalogProjectGroup {
  projectKey: string;
  label: string;
  isCurrentProject: boolean;
  designs: CatalogDesignEntry[];
}

export interface DesignCatalogSnapshot {
  currentProjectKey: string | null;
  groups: CatalogProjectGroup[];
}

export function formatRegionBadge(region: AnchorRegion | undefined, t: Translate): string | null {
  if (!region) return null;
  const pct = (v: number) => String(Math.round(Math.max(0, Math.min(1, v)) * 100));
  if (region.kind === "point") {
    return t("regionPoint", { x: pct(region.x), y: pct(region.y) });
  }
  const x2 = Math.min(1, region.x + (region.width ?? 0));
  const y2 = Math.min(1, region.y + (region.height ?? 0));
  return t("regionBox", { x1: pct(region.x), x2: pct(x2), y1: pct(region.y), y2: pct(y2) });
}

/** Everything the canvas needs from Paseo, so it can run against fakes in tests. */
export interface CreateSessionOptions {
  operationId?: string;
  provider?: string;
  modeId?: string;
  thinkingOptionId?: string;
}

export interface LaunchModelsSnapshot {
  inherited: LaunchModelOption | null;
  routes: readonly LaunchModelOption[];
  providers: readonly LaunchModelProviderGroup[];
}

export interface CanvasApi extends LivingApi {
  listDesigns(): Promise<DesignList>;
  getDesign(slug: string): Promise<DesignView>;
  getDesignVersion(slug: string): Promise<string>;
  addComment(slug: string, body: string, anchor: Anchor): Promise<Comment>;
  updateComment(slug: string, id: string, patch: { body?: string; status?: CommentStatus }): Promise<Comment>;
  deleteComment(slug: string, id: string): Promise<void>;
  markSent(
    slug: string,
    ids: string[],
    expectedBodies?: Record<string, string>,
  ): Promise<{ markedIds?: string[]; skippedIds?: string[] } | void>;
  moveElement(slug: string, artboardId: string, dcId: string, style: MoveStyle, expected: string): Promise<{ source: string; version: string }>;
  editText(slug: string, artboardId: string, target: TextTarget, before: string, after: string, expected: string): Promise<{ source: string; version: string }>;
  saveTweaks(slug: string, values: TweakValues): Promise<{ values: TweakValues; versions: Record<string, string> }>;
  moveArtboard(slug: string, artboardId: string, position: { x: number; y: number } | null): Promise<void>;
  sendToAgent(agentId: string, text: string, messageId: string, targetSlug: string): Promise<void>;
  startDesign?(agentId: string, brief: string): Promise<void>;
  renameDesign(slug: string, title: string): Promise<void>;
  deleteDesign(slug: string): Promise<string>;
  exportDesign(slug: string): Promise<{ fileName: string; base64: string }>;
  importDesign(base64: string): Promise<{ slug: string; title: string; kept: string[] }>;
  pickZip(): Promise<Blob | null>;
  exportArtboardPng?(
    slug: string,
    artboardId: string,
    height: number,
  ): Promise<{ fileName: string; base64: string; width: number; height: number; scale: 1 | 2 }>;
  exportAllPngs?(
    slug: string,
    heights: Record<string, number>,
  ): Promise<{ fileName: string; base64: string; count: number }>;
  uploadAsset?(
    slug: string,
    input: {
      fileName: string;
      mimeType: string;
      base64: string;
      artboardId: string;
      mode: "replace" | "insert";
      targetDcId?: string;
      position?: { x: number; y: number };
      expected: string;
    },
  ): Promise<{ assetPath: string; dcId: string | null; source: string | null; version: string | null }>;
  removeInsertedImage?(
    slug: string,
    artboardId: string,
    dcId: string,
    expected: string,
  ): Promise<{ source: string; version: string }>;
  pickImage?(): Promise<File | null>;
  createSession?(
    slug: string,
    options?: CreateSessionOptions,
  ): Promise<{ agentId: string; title?: string; openedInLeftPane?: boolean }>;
  listLaunchModels?(): Promise<LaunchModelsSnapshot>;
  getSyncStatus?(options?: { slug?: string; refreshVisibility?: boolean }): Promise<{
    repositoryId: string | null;
    defaultBranch: string | null;
    policy: RepoPolicyStatus;
    policyReason: string | null;
    activePrNumber: number | null;
    activePrUrl: string | null;
    designs: DesignSyncItem[];
  }>;
  syncDesigns?(options?: { slug?: string; allowPullNew?: boolean }): Promise<{
    repositoryId: string | null;
    policy: RepoPolicyStatus;
    policyReason: string | null;
    remoteCommit: string | null;
    results: SyncDesignOutcome[];
  }>;
  resolveSyncConflict?(
    slug: string,
    strategy: "keep-local" | "accept-remote",
    expected?: {
      expectedRemoteCommit?: string | null;
      expectedRemoteDigest?: string | null;
      expectedLocalDigest?: string | null;
    },
  ): Promise<{
    slug: string;
    action: "pushed" | "pulled" | "noop";
    commit: string | null;
  }>;
  publishPrDecisionCard?(slug: string, prNumber?: number): Promise<{
    repositoryId: string;
    prNumber: number;
    prUrl: string | null;
    commit: string;
    commentId: number;
    commentUrl: string | null;
    renderedArtboards: number;
    reusedArtboards: number;
    warnings: string[];
  }>;
  checkLivingDesigns?(options?: { slug?: string; fetchOrigin?: boolean }): Promise<{
    defaultBranch: string | null;
    items: LivingCheckItem[];
  }>;
  listAllDesigns?(options?: {
    refreshRemote?: boolean;
    onRemoteRefreshed?(fresh: DesignCatalogSnapshot): void;
  }): Promise<DesignCatalogSnapshot>;
  openCatalogDesign?(entry: CatalogDesignEntry): Promise<void>;
}

export interface PersistedCommentDraft {
  boardId: string;
  artboardTitle: string;
  picked: Picked;
  text: string;
}

export interface CanvasOptions {
  host: HTMLElement;
  t: Translate;
  api: CanvasApi;
  theme: ThemeColors;
  initialSlug: string | null;
  onSlugChange(slug: string | null): void;
  initialAgents?: readonly WorkspaceAgentSummary[];
  initialActiveLeftAgentId?: string | null;
  initialLaunchModels?: LaunchModelsSnapshot;
  initialCommentDraftBySlug?: Readonly<Record<string, PersistedCommentDraft | null>>;
  onCommentDraftChange?(slug: string, draft: PersistedCommentDraft | null): void;
  onOpenAgent?(agentId: string): void;
  readOnly?: boolean;
  pinnedSlug?: string | null;
  siblingWorkspaceNotice?: { workspaceName: string; onOpenWorkspace(): void } | null;
  onTitleChange?(title: string | null): void;
  pollMs?: number;
  livingPollMs?: number;
}

export interface CanvasHandle {
  setTheme(colors: ThemeColors): void;
  setAgentStatus(status: AgentStatus): void;
  setAgents(agents: readonly WorkspaceAgentSummary[], activeLeftAgentId: string | null): void;
  setLaunchModels?(models: LaunchModelsSnapshot): void;
  setSiblingWorkspaceNotice?(notice: { workspaceName: string; onOpenWorkspace(): void } | null): void;
  select(slug: string): void;
  expectNew(known: readonly string[]): void;
  destroy(): void;
}

interface Board {
  view: ArtboardView;
  wrap: HTMLDivElement;
  label: HTMLDivElement;
  frame: HTMLIFrameElement | null;
  error: HTMLDivElement | null;
  height: number;
  ready: boolean;
  placed: Placed | null;
  selfVersion: string | null;
  forceReload: boolean;
  writing: Promise<void>;
  editing: boolean;
  tweakCounts: Record<string, number> | null;
  layers: LayerNode[] | null;
  badge: HTMLSpanElement | null;
  staleBadge: HTMLButtonElement | null;
  dropDepth: number;
  dropBadge: HTMLDivElement | null;
}

type SideTab = "comments" | "tweaks" | "properties" | "impact";

type UndoEntry =
  | { kind: "element"; slug: string; boardId: string; dcId: string; before: MoveStyle; after: MoveStyle }
  | { kind: "text"; slug: string; boardId: string; target: TextTarget; before: string; after: string }
  | { kind: "artboard"; slug: string; boardId: string; before: { x: number; y: number } | null; after: { x: number; y: number } | null }
  | { kind: "inserted-image"; slug: string; boardId: string; dcId: string };

type Popover =
  | { kind: "new"; boardId: string; picked: Picked; viewport: { x: number; y: number; width: number; height: number } }
  | { kind: "existing"; id: string; boardId: string; viewport: { x: number; y: number; width: number; height: number }; editing: boolean };

const LIVING_FOCUS_RECHECK_MS = 5_000;

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function mountCanvas(options: CanvasOptions): CanvasHandle {
  const { host, t, api } = options;
  const doc = host.ownerDocument;
  const win = doc.defaultView;
  if (!win) throw new Error("The canvas needs a window");

  function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
    const node = doc.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function button(label: string, iconName: IconName | null, onClick: () => void, className = "dc-btn"): HTMLButtonElement {
    const node = el("button", className);
    node.type = "button";
    node.innerHTML = iconName ? icon(iconName) : "";
    if (label) {
      if (className.includes("dc-icon")) {
        const match = /^(.*?)\s*[(（]([^()（）]+)[)）]$/.exec(label);
        node.dataset.tip = match ? match[1]! : label;
        if (match) node.dataset.key = match[2]!;
        node.setAttribute("aria-label", label);
      } else node.append(doc.createTextNode(label));
    }
    node.addEventListener("click", (event) => {
      event.stopPropagation();
      onClick();
    });
    return node;
  }

  // ---- Structure ---------------------------------------------------------------------------

  const root = el("div", "dc-root");
  root.tabIndex = 0;
  root.dataset.testid = "design-canvas";
  const style = el("style");
  style.textContent = CANVAS_CSS;
  root.append(style);
  applyTheme(root, options.theme);

  const toolbar = el("div", "dc-toolbar");
  const picker = el("button", "dc-picker");
  picker.type = "button";
  picker.setAttribute("aria-haspopup", "menu");
  picker.setAttribute("aria-label", t("designPicker"));
  picker.dataset.testid = "design-canvas-picker";
  const pickerLabel = el("span", "dc-picker-label");
  picker.append(pickerLabel);
  picker.insertAdjacentHTML("beforeend", icon("chevron"));
  picker.addEventListener("click", (event) => {
    event.stopPropagation();
    if (menu) closeMenu();
    else openMenu();
  });
  const tools: Array<[CanvasMode, HTMLButtonElement]> = [
    ["move", button(`${t("toolMove")} (V)`, "pointer", () => setMode("move"), "dc-btn dc-icon")],
    ["hand", button(`${t("toolHand")} (H)`, "hand", () => setMode("hand"), "dc-btn dc-icon")],
    ["comment", button(`${t("commentMode")} (C)`, "comment", () => setMode("comment"), "dc-btn dc-icon")],
    ["preview", button(`${t("toolPreview")} (P)`, "play", () => setMode("preview"), "dc-btn dc-icon")],
  ];
  for (const [name, node] of tools) node.dataset.tool = name;
  const zoomOut = button(t("zoomOut"), "minus", () => zoomStep(-1), "dc-btn dc-icon");
  const zoomLabel = el("span", "dc-zoom", "100%");
  const zoomIn = button(t("zoomIn"), "plus", () => zoomStep(1), "dc-btn dc-icon");
  const fitButton = button(t("fit"), "fit", () => fit(), "dc-btn dc-icon");
  const guidesButton = button(t("guides"), "grid", () => setGuides(!guides), "dc-btn dc-icon");
  const insertImageButton = button(t("insertImage"), "image", () => void pickAndUploadImage(), "dc-btn dc-icon");
  insertImageButton.dataset.testid = "design-canvas-insert-image";
  insertImageButton.hidden = !api.uploadAsset || Boolean(options.readOnly);
  const status = el("span", "dc-status");
  const syncPill = el("button", "dc-sync-pill");
  syncPill.type = "button";
  syncPill.hidden = true;
  syncPill.dataset.testid = "design-canvas-sync-pill";
  syncPill.innerHTML = icon("cloud");
  const syncPillText = el("span");
  syncPill.append(syncPillText);
  syncPill.addEventListener("click", () => {
    void triggerSync(slug ?? undefined);
  });
  const livingPill = el("button", "dc-sync-pill dc-living-pill");
  livingPill.type = "button";
  livingPill.hidden = true;
  livingPill.dataset.testid = "design-canvas-living-pill";
  livingPill.append(el("span", "dc-living-ok-dot"), el("span", "", t("livingFreshPill")));
  livingPill.title = t("livingFreshPillHint");
  livingPill.setAttribute("aria-label", t("livingFreshPillHint"));
  livingPill.addEventListener("click", () => {
    if (living.getState().open) living.close();
    else living.open();
  });
  const panelButton = button(t("panel"), "sliders", () => togglePanel(), "dc-btn dc-icon");
  panelButton.dataset.testid = "design-canvas-panel";
  const sideTabButton = (tab: Exclude<SideTab, "impact">) => {
    const node = button(t(tab), null, () => chooseSide(tab), "dc-tab");
    node.dataset.side = tab;
    return node;
  };
  const propertiesButton = sideTabButton("properties");
  const tweaksButton = sideTabButton("tweaks");
  const sideButton = sideTabButton("comments");
  const commentBadge = el("span", "dc-badge");
  commentBadge.hidden = true;
  sideButton.append(commentBadge);
  toolbar.append(
    picker,
    el("span", "dc-sep"),
    ...tools.map(([, node]) => node),
    el("span", "dc-sep"),
    zoomOut,
    zoomLabel,
    zoomIn,
    fitButton,
    guidesButton,
    insertImageButton,
    el("span", "dc-spacer"),
    livingPill,
    syncPill,
    status,
    panelButton,
  );

  const syncBar = el("div", "dc-sync-bar");
  syncBar.hidden = true;
  syncBar.dataset.testid = "design-canvas-sync-bar";

  const siblingBar = el("div", "dc-sibling-bar");
  siblingBar.hidden = true;
  siblingBar.dataset.testid = "design-canvas-sibling-bar";
  function renderSiblingBar(notice: { workspaceName: string; onOpenWorkspace(): void } | null | undefined): void {
    siblingBar.innerHTML = "";
    siblingBar.hidden = !notice;
    if (!notice) return;
    siblingBar.append(
      el("span", "dc-sibling-bar-text", t("siblingWorkspaceBanner", { workspace: notice.workspaceName })),
      button(t("switchToOwnerWorkspace"), null, () => notice.onOpenWorkspace(), "dc-btn dc-primary"),
    );
  }
  renderSiblingBar(options.siblingWorkspaceNotice);

  const body = el("div", "dc-body");
  const viewport = el("div", "dc-viewport");
  const world = el("div", "dc-world");
  viewport.append(world);
  const side = el("div", "dc-side");
  const sideHead = el("div", "dc-side-head");
  const resolvedToggle = el("label", "dc-check");
  const resolvedBox = el("input");
  resolvedBox.type = "checkbox";
  resolvedToggle.append(resolvedBox, doc.createTextNode(t("showResolved")));
  const sideClose = button(t("close"), "close", () => closeSide(), "dc-btn dc-icon");
  sideHead.append(propertiesButton, tweaksButton, sideButton, el("span", "dc-side-title", t("livingPanelTitle")), el("span", "dc-spacer"), sideClose);

  interface SendModeControl {
    wrap: HTMLDivElement;
    autoBtn: HTMLButtonElement;
    autoText: HTMLSpanElement;
    newBtn: HTMLButtonElement;
    newLabel: HTMLSpanElement;
    modelBtn: HTMLButtonElement;
    modelMenu: HTMLDivElement;
  }

  let openModelMenu: HTMLDivElement | null = null;

  function closeModelMenus(): void {
    if (openModelMenu) {
      openModelMenu.hidden = true;
      openModelMenu = null;
    }
  }

  function buildTargetControl(testId: string): SendModeControl {
    const wrap = el("div", "dc-target-wrap");
    const label = el("div", "dc-target-label");
    label.append(el("span", "", t("sendTargetLabel")));

    const optionsRow = el("div", "dc-send-options");
    optionsRow.dataset.testid = testId;

    const autoBtn = el("button", "dc-send-auto dc-on");
    autoBtn.type = "button";
    autoBtn.dataset.testid = `${testId}-auto`;
    const autoDot = el("span", "dc-send-auto-dot");
    const autoText = el("span", "dc-send-auto-text", t("sendOptionAuto"));
    autoBtn.append(autoDot, autoText);
    autoBtn.addEventListener("click", (event) => {
      event.stopPropagation();
      closeModelMenus();
      renderTargetSelects();
    });

    const newSplit = el("div", "dc-send-new-split");
    const newBtn = el("button", "dc-send-new-btn");
    newBtn.type = "button";
    newBtn.dataset.testid = `${testId}-new`;
    newBtn.innerHTML = icon("plus");
    const newLabel = el("span", "", t("sendOptionNew"));
    newBtn.append(newLabel);
    newBtn.addEventListener("click", (event) => {
      event.stopPropagation();
      closeModelMenus();
      void triggerCreateNewChat();
    });

    const modelBtn = el("button", "dc-send-model-btn");
    modelBtn.type = "button";
    modelBtn.dataset.testid = `${testId}-model`;
    modelBtn.setAttribute("aria-label", t("sendNewModelMenuTitle"));
    modelBtn.innerHTML = icon("chevron");
    modelBtn.addEventListener("click", (event) => {
      event.stopPropagation();
      if (openModelMenu === modelMenu) {
        closeModelMenus();
        return;
      }
      closeModelMenus();
      openModelMenu = modelMenu;
      modelMenu.hidden = false;
      renderModelMenu(modelMenu);
      if (api.listLaunchModels) {
        void api
          .listLaunchModels()
          .then((fresh) => {
            if (destroyed) return;
            const changed = JSON.stringify(fresh) !== JSON.stringify(launchModels);
            launchModels = fresh;
            if (changed && openModelMenu === modelMenu) renderModelMenu(modelMenu);
          })
          .catch(() => {});
      }
    });

    const modelMenu = el("div", "dc-model-menu");
    modelMenu.hidden = true;
    modelMenu.dataset.testid = `${testId}-model-menu`;
    modelMenu.addEventListener("pointerdown", (event) => event.stopPropagation());

    newSplit.append(newBtn, modelBtn);
    optionsRow.append(autoBtn, newSplit);
    wrap.append(label, optionsRow, modelMenu);
    return { wrap, autoBtn, autoText, newBtn, newLabel, modelBtn, modelMenu };
  }

  const commentTarget = buildTargetControl("design-canvas-target-agent");
  const tweakTarget = buildTargetControl("design-canvas-tweak-target-agent");

  const commentsPane = el("div", "dc-pane");
  const sideList = el("div", "dc-side-list");
  const sideFoot = el("div", "dc-side-foot");
  const sendButton = button("", "send", () => void sendComments(), "dc-btn dc-primary");
  sendButton.dataset.testid = "design-canvas-send";
  const sendLabel = el("span");
  sendButton.append(sendLabel);
  const sendHint = el("span", "dc-hint");
  sideFoot.append(commentTarget.wrap, sendButton, sendHint);
  const commentsBar = el("div", "dc-pane-bar");
  commentsBar.append(resolvedToggle);
  commentsPane.append(commentsBar, sideList, sideFoot);

  const tweaksPane = el("div", "dc-pane");
  tweaksPane.dataset.testid = "design-canvas-tweaks";
  const tweakList = el("div", "dc-side-list dc-tweaks");
  const tweakFoot = el("div", "dc-side-foot");
  const tweakActions = el("div", "dc-row dc-tweak-actions");
  const resetButton = button(t("resetTweaks"), "reopen", () => void resetTweaks());
  const applyButton = button(t("applyTweaks"), "check", () => void applyTweaks());
  tweakActions.append(resetButton, applyButton);
  const suggestButton = button(t("suggestTweaks"), "sparkles", () => void suggestTweaks(), "dc-btn dc-primary");
  const tweakHint = el("span", "dc-hint");
  tweakFoot.append(tweakTarget.wrap, tweakActions, suggestButton, tweakHint);
  tweaksPane.append(tweakList, tweakFoot);

  const propertiesPane = el("div", "dc-pane");
  propertiesPane.dataset.testid = "design-canvas-properties";
  const tree = el("div", "dc-side-list dc-tree");
  const props = el("div", "dc-props");
  props.hidden = true;
  propertiesPane.append(tree, props);
  const living = new LivingImpactController({
    api: () => (isReadOnly() ? {} : api),
    flushEdits: (targetSlug) => flushBeforeSyncOrPublish(targetSlug),
    sendToChat: sendLivingHandoff,
    designContext: (targetSlug) => ({
      manifest: design?.slug === targetSlug ? design.manifest : null,
      storagePath: design?.storagePath ?? list?.storagePath ?? null,
    }),
    onDesignChanged: async (targetSlug) => {
      await loadList();
      if (slug === targetSlug) await loadDesign();
    },
    onLivingChanged: () => void refreshSyncStatus(false),
    notify: showLivingNotice,
    isVisible: () => !doc.hidden,
    ...(options.livingPollMs ? { pollMs: options.livingPollMs } : {}),
  });
  const impactPanel = createLivingPanel({
    doc,
    t,
    controller: living,
    onFocusBoard: (boardId) => focusBoard(boardId),
    chatTarget: () => currentTarget().agent,
  });
  side.append(sideHead, commentsPane, tweaksPane, propertiesPane, impactPanel.node);
  body.append(viewport, side);
  root.append(toolbar, syncBar, siblingBar, body);
  host.append(root);

  // ---- State -------------------------------------------------------------------------------

  let destroyed = false;
  let list: DesignList | null = null;
  let slug: string | null = options.initialSlug;
  let design: DesignView | null = null;
  let comments: Comment[] = [];
  const boards = new Map<string, Board>();
  let view: View = { x: 48, y: 48, zoom: 1 };
  let userMoved = false;
  let mode: CanvasMode = "move";
  const undoStack: UndoEntry[] = [];
  const redoStack: UndoEntry[] = [];
  const pendingMoves = new Map<
    string,
    { slug: string; originEpoch: number; board: Board; dcId: string; before: MoveStyle; after: MoveStyle; timer: ReturnType<typeof setTimeout> }
  >();
  const writesBySlug = new Map<string, Promise<void>>();
  const writeGenBySlug = new Map<string, number>();
  const slugGeneration = new Map<string, number>();
  const deletingSlugs = new Set<string>();
  let selectionEpoch = 0;
  let loadEpoch = 0;
  let unmovableToastAt = 0;
  let guides = false;
  let showResolved = false;
  let sideTab: SideTab = "comments";
  let sideBeforeComment: SideTab | null | undefined;
  let sideBeforeImpact: SideTab | null = null;
  let selection: { boardId: string; node: Selection } | null = null;
  const folded = new Set<string>();
  let tweakValues: TweakValues = {};
  let pendingTweakSave: { slug: string; values: TweakValues; timer: ReturnType<typeof setTimeout> } | null = null;
  const tweakSavingBySlug = new Map<string, Promise<void>>();
  const tweaksInFlightBySlug = new Map<string, number>();
  let tweaksRendered = "";
  let tweakShown: string | null = null;
  let tweakDragging = false;
  let tweakHoverNames: string[] = [];
  const tweakRows = new Map<string, { row: HTMLElement; uses: HTMLElement; tweak: Tweak }>();
  let menu: HTMLDivElement | null = null;
  let menuRenaming: string | null = null;
  let menuAsking: string | null = null;
  let menuQuery = "";
  let catalogSnapshot: DesignCatalogSnapshot | null = null;
  let lastCatalogRemoteRefreshAt = 0;
  let openingCatalogCardId: string | null = null;
  let pendingReveal: { id: string; boardId: string; timer: ReturnType<typeof setTimeout> } | null = null;
  let lastReportedTitle: string | null | undefined = undefined;
  let rowMenu: { slug: string; node: HTMLDivElement; anchor: HTMLElement } | null = null;
  let popover: { state: Popover; node: HTMLDivElement } | null = null;
  let agentStatus: AgentStatus = null;
  let liveAgents: WorkspaceAgentSummary[] = [...(options.initialAgents ?? [])];
  let activeLeftAgentId: string | null = options.initialActiveLeftAgentId ?? null;
  let launchModels: LaunchModelsSnapshot = options.initialLaunchModels ?? {
    inherited: null,
    routes: [],
    providers: [],
  };
  const draftBySlug = new Map<string, PersistedCommentDraft | null>(
    Object.entries(options.initialCommentDraftBySlug ?? {}),
  );
  let sending = false;
  let syncBusy = false;
  let syncStatusSeq = 0;
  let syncStateSnapshot: {
    repositoryId: string | null;
    policy: RepoPolicyStatus;
    policyReason: string | null;
    bySlug: Map<string, DesignSyncItem>;
  } | null = null;

  async function flushBeforeSyncOrPublish(targetSlug?: string): Promise<void> {
    const slugsToFlush = targetSlug ? [targetSlug] : [...new Set([...pendingMoves.values()].map((m) => m.slug).concat(pendingTweakSave ? [pendingTweakSave.slug] : []))];
    for (const s of slugsToFlush) {
      flushPendingEditsFor(s);
    }
    const inFlight: Array<Promise<unknown>> = [];
    for (const s of slugsToFlush) {
      const w = writesBySlug.get(s);
      if (w) inFlight.push(w);
      const tw = tweakSavingBySlug.get(s);
      if (tw) inFlight.push(tw);
    }
    if (inFlight.length > 0) await Promise.allSettled(inFlight);
  }

  function renderSyncUi(): void {
    if (isReadOnly()) {
      syncPill.hidden = true;
      livingPill.hidden = true;
      syncBar.hidden = true;
      return;
    }
    const repositoryId = syncStateSnapshot?.repositoryId ?? null;
    const policy = syncStateSnapshot?.policy ?? null;
    const bySlug = syncStateSnapshot?.bySlug ?? null;
    const item = slug && bySlug ? (bySlug.get(slug) ?? null) : null;
    const showGitHubSync = Boolean(api.getSyncStatus && repositoryId && policy && policy !== "non_github" && policy !== "sync_off");
    const isConflicted = Boolean(item?.unresolvedConflict || item?.status === "conflict");

    if (!showGitHubSync) {
      syncPill.hidden = true;
    } else {
      syncPill.hidden = false;
      syncPill.disabled = syncBusy;
      syncPill.classList.toggle("dc-sync-danger", isConflicted || item?.status === "error");
      const label = syncBusy
        ? t("syncingGithub")
        : isConflicted
          ? t("syncStatusConflict")
          : policy === "blocked_public" || item?.status === "public_blocked"
            ? t("syncStatusPublicBlocked")
            : item?.status === "error"
              ? t("syncStatusError")
              : item?.status === "synced"
                ? t("syncStatusSynced")
                : item?.status === "offline"
                  ? t("syncStatusOffline")
                  : t("syncStatusLocal");
      syncPillText.textContent = label;
      syncPill.title = t("syncPillHint");
      syncPill.setAttribute("aria-label", `${label}. ${t("syncPillHint")}`);
    }

    const livingState = living.getState();
    const bar = slug && api.getLivingImpact ? livingBar(livingState) : null;
    const showFreshLivingPill = Boolean(slug && api.getLivingImpact && hasLivingTracking(livingState) && !bar);
    livingPill.hidden = !showFreshLivingPill;
    livingPill.classList.toggle("dc-on", showFreshLivingPill && livingState.open);
    livingPill.setAttribute("aria-expanded", String(showFreshLivingPill && livingState.open));

    syncBar.innerHTML = "";
    delete syncBar.dataset.living;
    if (showGitHubSync && slug && isConflicted && api.resolveSyncConflict) {
      syncBar.hidden = false;
      syncBar.classList.add("dc-sync-conflict");
      const text = el("span", "dc-sync-bar-text", item?.conflictReason || t("syncConflictBanner"));
      const expected = {
        expectedRemoteCommit: item?.conflictRemoteCommit ?? null,
        expectedRemoteDigest: item?.conflictRemoteDigest ?? null,
        expectedLocalDigest: item?.conflictLocalDigest ?? null,
      };
      const keepBtn = button(
        t("syncKeepLocal"),
        "upload",
        () => void resolveConflictFromUi(slug!, "keep-local", expected),
        "dc-btn dc-primary",
      );
      const remoteBtn = button(
        t("syncAcceptRemote"),
        "download",
        () => void resolveConflictFromUi(slug!, "accept-remote", expected),
      );
      syncBar.append(text, keepBtn, remoteBtn);
      return;
    }

    // Living Design renders independently of GitHub sync settings so local-only users stay informed.
    syncBar.classList.remove("dc-sync-conflict");
    syncBar.hidden = !bar;
    if (bar) renderLivingBar(bar);
  }

  function renderLivingBar(bar: LivingBar): void {
    const state = living.getState();
    const busy = state.busy !== null || syncBusy;
    syncBar.dataset.living = bar.kind;
    const text = el("span", "dc-sync-bar-text");
    text.append(el("span", bar.kind === "running" ? "dc-dot" : "dc-living-dot"), doc.createTextNode(livingBarText(bar, t)));

    const testButton = (id: string, node: HTMLButtonElement): HTMLButtonElement => {
      node.dataset.testid = `design-canvas-living-${id}`;
      return node;
    };
    const toggle = testButton(
      "view",
      button(
        t(state.open ? "livingHideImpact" : "livingViewImpact"),
        null,
        () => (living.getState().open ? living.close() : living.open()),
        `dc-btn dc-bar-btn ${!state.open && (bar.kind === "stale" || bar.kind === "unknown") ? "dc-primary" : "dc-outline"}`,
      ),
    );
    toggle.setAttribute("aria-expanded", String(state.open));

    const actions: HTMLButtonElement[] = [];
    if (bar.kind === "ready") {
      actions.push(
        testButton("apply", button(t("livingApplyCandidate"), "check", () => void living.settleCandidate("apply"), "dc-btn dc-bar-btn dc-primary")),
      );
    }
    if (bar.kind === "ready" || bar.kind === "blocked") {
      actions.push(
        testButton("discard", button(t("livingDiscardCandidate"), null, () => void living.settleCandidate("discard"), "dc-btn dc-bar-btn")),
      );
    }
    if ((bar.kind === "stale" || bar.kind === "unknown") && !state.open) {
      const alignLabel = bar.kind === "stale" && bar.count > 1 ? t("livingMarkAllAligned") : t("livingMarkAligned");
      const align = testButton("align", button(alignLabel, null, () => void living.markAligned(), "dc-btn dc-bar-btn"));
      align.title = t("livingMarkAlignedHint");
      actions.push(align);
    }
    for (const node of actions) node.disabled = busy;
    if (bar.kind === "stale" || bar.kind === "unknown") syncBar.append(text, toggle, ...actions);
    else syncBar.append(text, ...actions, toggle);
  }

  function showLivingNotice(notice: LivingNotice): void {
    const { onOpenAgent } = options;
    const followUp =
      notice.kind === "aligned" && notice.undo
        ? { label: t("undo"), onClick: notice.undo }
        : notice.kind === "handed_off" && onOpenAgent
          ? { label: t("viewConversation"), onClick: () => onOpenAgent(notice.agentId) }
          : undefined;
    toast(livingNoticeText(notice, t), followUp);
  }

  async function sendLivingHandoff(
    targetSlug: string,
    build: (agentId: string) => { text: string; messageId: string },
  ): Promise<{ agentId: string; title: string } | null> {
    let target: { id: string; title: string } | null = currentTarget().agent;
    if (!target) {
      if (!api.createSession) throw new Error(t("sendNeedLeftChat"));
      const created = await api.createSession(targetSlug);
      if (destroyed) return null;
      target = { id: created.agentId, title: adoptCreatedSession(targetSlug, created) };
      renderTargetSelects();
      renderSide();
    }
    const message = build(target.id);
    await api.sendToAgent(target.id, message.text, message.messageId, targetSlug);
    return { agentId: target.id, title: target.title };
  }

  function impactShown(): boolean {
    return !side.hidden && sideTab === "impact";
  }

  function onLivingState(): void {
    if (destroyed) return;
    const { open } = living.getState();
    if (open && !impactShown()) {
      sideBeforeImpact = side.hidden ? null : sideTab;
      setSide("impact");
    } else if (!open && impactShown()) {
      setSide(sideBeforeImpact);
    }
    impactPanel.render();
    renderSyncUi();
    renderStaleBadges();
  }

  async function refreshSyncStatus(refreshVisibility = false): Promise<void> {
    if (!api.getSyncStatus || isReadOnly()) return;
    const seq = ++syncStatusSeq;
    try {
      const res = await api.getSyncStatus({ refreshVisibility });
      if (destroyed || seq !== syncStatusSeq) return;
      syncStateSnapshot = {
        repositoryId: res.repositoryId,
        policy: res.policy,
        policyReason: res.policyReason,
        bySlug: new Map(res.designs.map((d) => [d.slug, d])),
      };
      living.setSyncItem(slug ? (syncStateSnapshot.bySlug.get(slug) ?? null) : null);
      renderSyncUi();
    } catch {
      // Non-blocking status check; leave local editing uninterrupted.
    }
  }

  async function triggerSync(targetSlug?: string): Promise<void> {
    if (!api.syncDesigns || syncBusy || isReadOnly()) return;
    syncBusy = true;
    renderSyncUi();
    try {
      await flushBeforeSyncOrPublish(targetSlug);
      const res = await api.syncDesigns({ slug: targetSlug, allowPullNew: !targetSlug });
      if (destroyed) return;
      if (res.policy !== "allowed_private" && res.policy !== "allowed_public") {
        toast(t("syncResultBlocked", { reason: res.policyReason ?? res.policy }));
      } else {
        const errors = res.results.filter((r) => r.action === "error");
        const conflicts = res.results.filter((r) => r.action === "conflict");
        const localMissing = res.results.filter((r) => r.action === "local_missing_remote_exists");
        const pushed = res.results.filter((r) => r.action === "pushed");
        const pulled = res.results.filter((r) => r.action === "pulled");

        if (pulled.length > 0) {
          await loadList();
          if (slug) await loadDesign();
        }

        if (errors.length > 0) {
          toast(t("syncResultError", { error: errors[0]!.error ?? "unknown error" }));
        } else if (conflicts.length > 0) {
          toast(t("syncResultConflict"));
        } else if (localMissing.length > 0 && pushed.length === 0 && pulled.length === 0) {
          toast(t("syncResultLocalMissing"));
        } else if (pushed.length + pulled.length > 1) {
          toast(t("syncResultBatch", { pushed: String(pushed.length), pulled: String(pulled.length) }));
        } else if (pushed.length === 1 && pushed[0]!.commit) {
          const s = pushed[0]!.slug;
          const title = s === slug ? (design?.manifest?.title ?? s) : s;
          toast(t("syncResultPushed", { title, commit: pushed[0]!.commit.slice(0, 7) }));
        } else if (pulled.length === 1 && pulled[0]!.commit) {
          const s = pulled[0]!.slug;
          const title = s === slug ? (design?.manifest?.title ?? s) : s;
          toast(t("syncResultPulled", { title, commit: pulled[0]!.commit.slice(0, 7) }));
        } else {
          toast(t("syncResultUpToDate"));
        }
      }
      await refreshSyncStatus(false);
    } catch (error) {
      fail(error);
    } finally {
      syncBusy = false;
      renderSyncUi();
    }
  }

  async function resolveConflictFromUi(
    targetSlug: string,
    strategy: "keep-local" | "accept-remote",
    expected?: {
      expectedRemoteCommit?: string | null;
      expectedRemoteDigest?: string | null;
      expectedLocalDigest?: string | null;
    },
  ): Promise<void> {
    if (!api.resolveSyncConflict || syncBusy) return;
    syncBusy = true;
    renderSyncUi();
    try {
      await flushBeforeSyncOrPublish(targetSlug);
      const res = await api.resolveSyncConflict(targetSlug, strategy, expected);
      toast(t("syncConflictResolved", { action: res.action }));
      if (strategy === "accept-remote") {
        await loadList();
        if (slug === targetSlug) await loadDesign();
      }
      await refreshSyncStatus(false);
    } catch (error) {
      fail(error);
      await refreshSyncStatus(false);
    } finally {
      syncBusy = false;
      renderSyncUi();
    }
  }

  async function publishPrFromMenu(summary: DesignSummary): Promise<void> {
    if (!api.publishPrDecisionCard || syncBusy || isReadOnly()) return;
    syncBusy = true;
    renderSyncUi();
    toast(t("publishingPr"));
    try {
      await flushBeforeSyncOrPublish(summary.slug);
      const res = await api.publishPrDecisionCard(summary.slug);
      toast(
        t("prPublished", {
          pr: String(res.prNumber),
          count: String(res.renderedArtboards + res.reusedArtboards),
        }),
      );
      await refreshSyncStatus(false);
    } catch (error) {
      fail(error);
      await refreshSyncStatus(false);
    } finally {
      syncBusy = false;
      renderSyncUi();
    }
  }

  let creatingSession = false;
  let expectingNew: Set<string> | null = null;
  let spaceHeld = false;
  let banner: HTMLDivElement | null = null;
  let readOnlyBanner: HTMLDivElement | null = null;
  let empty: HTMLDivElement | null = null;
  let modal: HTMLDivElement | null = null;
  let toastTimer: ReturnType<typeof setTimeout> | null = null;
  let layoutQueued = false;

  // ---- Small helpers -----------------------------------------------------------------------

  function isReadOnly(): boolean {
    return Boolean(options.readOnly || list?.readOnly || design?.readOnly);
  }

  function currentTarget() {
    return resolveEffectiveTargetAgent({
      pinnedAgentId: null,
      activeLeftAgentId,
      fallbackAgentId: null,
      liveAgents,
      strictLeftOnly: true,
    });
  }

  function renderModelMenu(menuNode: HTMLDivElement): void {
    menuNode.innerHTML = "";
    const inheritedValue = launchModels.inherited?.value ?? null;
    const findHumanLabel = (val: string | null): string | null => {
      if (!val) return null;
      const route = launchModels.routes.find((r) => r.value === val);
      if (route) return route.label;
      for (const group of launchModels.providers) {
        const hit = group.models.find((m) => m.value === val);
        if (hit) return `${hit.label} · ${group.label}`;
      }
      return launchModels.inherited?.label ?? val;
    };

    const addOption = (title: string, subtitle: string | null, opts?: CreateSessionOptions, selected = false) => {
      const btn = el("button", selected ? "dc-model-item dc-selected" : "dc-model-item");
      btn.type = "button";
      const head = el("span", "dc-model-item-head");
      head.append(el("span", "dc-model-item-title", title));
      if (selected) head.append(el("span", "dc-model-item-check", "✓"));
      btn.append(head);
      if (subtitle) btn.append(el("span", "dc-model-item-sub", subtitle));
      btn.addEventListener("click", (event) => {
        event.stopPropagation();
        closeModelMenus();
        void triggerCreateNewChat(opts);
      });
      menuNode.append(btn);
    };

    const inheritSub = findHumanLabel(inheritedValue);
    addOption(t("sendModelInherit"), inheritSub, undefined, true);

    if (launchModels.routes.length > 0) {
      menuNode.append(el("div", "dc-model-group", t("sendModelRoutesGroup")));
      for (const route of launchModels.routes) {
        addOption(
          route.label,
          route.description ?? null,
          { provider: route.value },
          Boolean(inheritedValue && route.value === inheritedValue),
        );
      }
    }

    if (launchModels.providers.length > 0) {
      for (const group of launchModels.providers) {
        if (group.models.length === 0) continue;
        menuNode.append(el("div", "dc-model-group", group.label));
        for (const model of group.models) {
          addOption(
            model.label,
            model.description ?? null,
            { provider: model.value },
            Boolean(inheritedValue && model.value === inheritedValue),
          );
        }
      }
    }
  }

  /** Makes a chat created from the canvas the current send target before the next agent poll sees it. */
  function adoptCreatedSession(
    targetSlug: string,
    created: { agentId: string; title?: string },
    createOpts?: CreateSessionOptions,
  ): string {
    const createdTitle = created.title ?? (design?.manifest?.title ?? targetSlug);
    if (!liveAgents.some((a) => a.id === created.agentId)) {
      liveAgents = [
        {
          id: created.agentId,
          title: createdTitle,
          provider: createOpts?.provider?.split("/")[0] ?? "agent",
          model: createOpts?.provider?.includes("/") ? createOpts.provider.slice(createOpts.provider.indexOf("/") + 1) : null,
          status: "idle",
          updatedAt: new Date().toISOString(),
        },
        ...liveAgents,
      ];
    }
    activeLeftAgentId = created.agentId;
    return createdTitle;
  }

  async function triggerCreateNewChat(createOpts?: CreateSessionOptions): Promise<void> {
    const frozenSlug = slug;
    if (isReadOnly() || !frozenSlug || !api.createSession || creatingSession) return;
    creatingSession = true;
    renderTargetSelects();
    renderSide();
    renderTweakButtons();
    try {
      const created = await api.createSession(frozenSlug, createOpts);
      if (destroyed) return;
      const createdTitle = adoptCreatedSession(frozenSlug, created, createOpts);
      if (created.openedInLeftPane === false && options.onOpenAgent) {
        const targetId = created.agentId;
        toast(t("sendNewCreatedToast", { agent: createdTitle }), {
          label: t("viewConversation"),
          onClick: () => options.onOpenAgent?.(targetId),
        });
      } else {
        toast(t("sendNewCreatedToast", { agent: createdTitle }));
      }
    } catch (error) {
      fail(error);
    } finally {
      creatingSession = false;
      renderTargetSelects();
      renderStatus();
      renderSide();
      renderTweakButtons();
    }
  }

  function renderTargetSelects(): void {
    const resolution = currentTarget();
    const ro = isReadOnly();
    const canCreate = !ro && Boolean(slug) && Boolean(api.createSession);
    const hasModels =
      Boolean(api.listLaunchModels) ||
      launchModels.routes.length > 0 ||
      launchModels.providers.length > 0 ||
      Boolean(launchModels.inherited);

    for (const control of [commentTarget, tweakTarget]) {
      control.wrap.hidden = ro;
      if (resolution.agent) {
        control.autoBtn.classList.add("dc-on");
        control.autoBtn.classList.remove("dc-missing");
        control.autoText.textContent = t("sendOptionAuto");
        control.autoBtn.title = `${t("sendOptionAuto")}: ${resolution.agent.title}`;
      } else {
        control.autoBtn.classList.remove("dc-on");
        control.autoBtn.classList.add("dc-missing");
        control.autoText.textContent = t("sendOptionAutoNone");
        control.autoBtn.title = t("sendNeedLeftChat");
      }
      control.newLabel.textContent = creatingSession ? t("sendOptionNewCreating") : t("sendOptionNew");
      control.newBtn.disabled = !canCreate || creatingSession;
      control.modelBtn.hidden = !canCreate || !hasModels;
      control.modelBtn.disabled = !canCreate || creatingSession;
      if (openModelMenu === control.modelMenu && !control.modelMenu.hidden) {
        renderModelMenu(control.modelMenu);
      }
    }
  }

  function toast(message: string, action?: { label: string; onClick: () => void }): void {
    if (destroyed) return;
    root.querySelector(".dc-toast")?.remove();
    const node = el("div", "dc-toast", message);
    if (action) {
      node.classList.add("dc-toast-interactive");
      const btn = el("button", "dc-toast-action", action.label);
      btn.type = "button";
      btn.addEventListener("click", () => {
        node.remove();
        action.onClick();
      });
      node.append(btn);
    }
    root.append(node);
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => node.remove(), action ? 8000 : 3500);
  }

  function fail(error: unknown): void {
    toast(t("error", { error: describe(error) }));
  }

  function post(board: Board, message: RuntimeCommand): void {
    board.frame?.contentWindow?.postMessage({ mark: PROTOCOL_MARK, ...message }, "*");
  }

  function broadcast(message: RuntimeCommand): void {
    for (const board of boards.values()) if (board.ready) post(board, message);
  }

  function viewportSize(): { width: number; height: number } {
    return { width: viewport.clientWidth, height: viewport.clientHeight };
  }

  function toScreen(boardId: string, rect: { x: number; y: number; width: number; height: number }) {
    const placed = boards.get(boardId)?.placed;
    if (!placed) return null;
    return {
      x: view.x + (placed.x + rect.x) * view.zoom,
      y: view.y + (placed.y + rect.y) * view.zoom,
      width: rect.width * view.zoom,
      height: rect.height * view.zoom,
    };
  }

  function syncReadOnlyUi(): void {
    const ro = isReadOnly();
    insertImageButton.hidden = !api.uploadAsset || ro;
    readOnlyBanner?.remove();
    readOnlyBanner = null;
    if (ro) {
      readOnlyBanner = el("div", "dc-readonly-banner");
      const iconWrap = el("span");
      iconWrap.innerHTML = icon("alert");
      readOnlyBanner.append(iconWrap, el("span", "", t("readOnlyBanner")));
      viewport.append(readOnlyBanner);
    }
    renderTargetSelects();
  }

  // ---- View --------------------------------------------------------------------------------

  let sentZoom = 0;
  let zoomQueued = false;
  function sendZoom(): void {
    zoomQueued = false;
    if (sentZoom === view.zoom) return;
    sentZoom = view.zoom;
    broadcast({ type: "zoom", zoom: view.zoom });
  }

  function applyView(): void {
    if (!zoomQueued && sentZoom !== view.zoom) {
      zoomQueued = true;
      win!.requestAnimationFrame(sendZoom);
    }
    world.style.transform = `translate(${view.x}px, ${view.y}px) scale(${view.zoom})`;
    zoomLabel.textContent = `${Math.round(view.zoom * 100)}%`;
    for (const board of boards.values()) {
      board.label.style.transform = `scale(${1 / view.zoom})`;
      const screenWidth = Math.max(48, Math.floor(board.view.width * view.zoom));
      board.label.style.maxWidth = `${screenWidth}px`;
      board.label.classList.toggle("dc-board-label-compact", screenWidth < 210);
    }
    positionPopover();
  }

  function setView(next: View, byUser: boolean): void {
    view = next;
    if (byUser) userMoved = true;
    applyView();
  }

  function contentBounds() {
    return bounds([...boards.values()].flatMap((board) => (board.placed ? [board.placed] : [])));
  }

  function fit(): void {
    const { width, height } = viewportSize();
    setView(fitView(contentBounds(), width, height), false);
    userMoved = false;
  }

  function zoomStep(direction: 1 | -1): void {
    const { width, height } = viewportSize();
    setView(zoomAt(view, stepZoom(view.zoom, direction), width / 2, height / 2), true);
  }

  function wheel(deltaX: number, deltaY: number, zoom: boolean, px: number, py: number): void {
    if (zoom) {
      const step = Math.max(-60, Math.min(60, deltaY));
      setView(zoomAt(view, view.zoom * Math.exp(-step * 0.01), px, py), true);
    } else {
      setView({ ...view, x: view.x - deltaX, y: view.y - deltaY }, true);
    }
  }

  function relayout(): void {
    layoutQueued = false;
    if (!design?.manifest) return;
    const order = design.artboards.map((artboard) => boards.get(artboard.id)).filter((b): b is Board => !!b);
    const placed = layoutBoards(
      order.map((board) => ({
        id: board.view.id,
        width: board.view.width,
        height: board.height,
        ...(board.view.group !== undefined ? { group: board.view.group } : {}),
        ...(board.view.x !== undefined && board.view.y !== undefined ? { x: board.view.x, y: board.view.y } : {}),
      })),
    );
    for (const rect of placed) {
      const board = boards.get(rect.id);
      if (!board) continue;
      board.placed = rect;
      Object.assign(board.wrap.style, {
        left: `${rect.x}px`,
        top: `${rect.y}px`,
        width: `${rect.width}px`,
        height: `${rect.height}px`,
      });
      if (board.frame) board.frame.style.height = `${rect.height}px`;
    }
    if (!userMoved) fit();
    else applyView();
  }

  function queueLayout(): void {
    if (layoutQueued) return;
    layoutQueued = true;
    win!.requestAnimationFrame(relayout);
  }

  // ---- PNG Export & Local Image Upload -----------------------------------------------------

  async function exportBoardPng(board: Board, btn: HTMLButtonElement): Promise<void> {
    if (!slug || !api.exportArtboardPng || btn.disabled) return;
    btn.disabled = true;
    toast(t("exportingPng"));
    try {
      const result = await api.exportArtboardPng(slug, board.view.id, Math.round(board.height));
      downloadBase64File(win!, doc, root, result.fileName, result.base64, "image/png");
      toast(
        t("pngExported", {
          file: result.fileName,
          width: String(result.width),
          height: String(result.height),
          scale: String(result.scale),
        }),
      );
    } catch (error) {
      fail(error);
    } finally {
      btn.disabled = false;
    }
  }

  async function exportAllPngsFromMenu(summary: DesignSummary): Promise<void> {
    if (!api.exportAllPngs) return;
    toast(t("exportingPng"));
    try {
      const heights: Record<string, number> = {};
      if (summary.slug === slug) {
        for (const board of boards.values()) heights[board.view.id] = Math.round(board.height);
      }
      const result = await api.exportAllPngs(summary.slug, heights);
      downloadBase64File(win!, doc, root, result.fileName, result.base64, "application/zip");
      toast(t("allPngsExported", { count: String(result.count), file: result.fileName }));
    } catch (error) {
      fail(error);
    }
  }

  function targetBoardForPasteOrPick(): Board | null {
    if (selection) {
      const selected = boards.get(selection.boardId);
      if (selected) return selected;
    }
    const first = design?.artboards[0];
    return first ? (boards.get(first.id) ?? null) : null;
  }

  async function pickAndUploadImage(): Promise<void> {
    const currentSlug = slug;
    if (!currentSlug || deletingSlugs.has(currentSlug) || isReadOnly() || !api.uploadAsset) return;
    const originEpoch = selectionEpoch;
    const board = targetBoardForPasteOrPick();
    if (!board) return;
    const selectedImg =
      selection && selection.boardId === board.view.id && selection.node.tag.toLowerCase() === "img"
        ? selection.node.id
        : undefined;
    const file = await (api.pickImage ? api.pickImage() : pickImage());
    if (!file || destroyed || slug !== currentSlug || selectionEpoch !== originEpoch || deletingSlugs.has(currentSlug)) return;
    await uploadImageToBoard(board, file, undefined, { targetSlug: currentSlug, originEpoch, selectedImg });
  }

  async function uploadImageToBoard(
    board: Board,
    file: File,
    position?: { x: number; y: number },
    captured?: { targetSlug: string; originEpoch: number; selectedImg?: string },
  ): Promise<void> {
    const currentSlug = captured?.targetSlug ?? slug;
    if (!currentSlug || deletingSlugs.has(currentSlug) || isReadOnly() || !api.uploadAsset) return;
    const originEpoch = captured?.originEpoch ?? selectionEpoch;
    const mimeType = inferImageMime(file);
    if (!mimeType) {
      toast(t("imageOnly"));
      return;
    }
    const selectedImg = captured
      ? captured.selectedImg
      : selection && selection.boardId === board.view.id && selection.node.tag.toLowerCase() === "img"
        ? selection.node.id
        : undefined;
    const modeKind = selectedImg ? "replace" : "insert";
    const writeGen = slugGeneration.get(currentSlug) ?? 0;

    let shouldReload = false;
    const task = async () => {
      try {
        const base64 = await fileToBase64(file);
        if (deletingSlugs.has(currentSlug) || (slugGeneration.get(currentSlug) ?? 0) !== writeGen) return;
        const result = await api.uploadAsset!(currentSlug, {
          fileName: file.name || "pasted-image.png",
          mimeType,
          base64,
          artboardId: board.view.id,
          mode: modeKind,
          ...(selectedImg ? { targetDcId: selectedImg } : {}),
          ...(position ? { position } : {}),
          expected: board.view.source,
        });
        if (result.source) {
          board.view = { ...board.view, source: result.source };
        }
        board.forceReload = true;
        if (modeKind === "insert" && result.dcId) {
          if (!destroyed && slug === currentSlug && selectionEpoch === originEpoch) {
            undoStack.push({ kind: "inserted-image", slug: currentSlug, boardId: board.view.id, dcId: result.dcId });
            redoStack.length = 0;
          }
          toast(t("imageInserted", { path: result.assetPath }));
        } else if (modeKind === "replace" && selectedImg) {
          toast(t("imageReplaced", { id: selectedImg, path: result.assetPath }));
        } else {
          toast(t("imageUploaded", { path: result.assetPath }));
        }
        shouldReload = true;
      } catch (error) {
        const msg = describe(error);
        toast(/changed on disk/.test(msg) ? t("moveConflict", { file: board.view.file }) : t("imageUploadFailed", { error: msg }));
        shouldReload = true;
      }
    };
    const next = trackWrite(currentSlug, board.writing.then(task, task));
    board.writing = next;
    await next;
    if (shouldReload && !destroyed && slug === currentSlug && selectionEpoch === originEpoch) {
      await loadDesign();
    }
  }

  function showBoardDropHighlight(board: Board, active: boolean): void {
    board.wrap.classList.toggle("dc-drop-over", active);
    if (active) {
      if (!board.dropBadge) {
        const badge = el("div", "dc-board-drop-badge");
        const selectedImg =
          selection && selection.boardId === board.view.id && selection.node.tag.toLowerCase() === "img"
            ? selection.node.id
            : null;
        badge.append(
          el("span", "", selectedImg ? t("dropImageReplaceBadge", { id: selectedImg }) : t("dropImageBadge")),
        );
        board.dropBadge = badge;
        board.wrap.append(badge);
      }
    } else {
      board.dropBadge?.remove();
      board.dropBadge = null;
    }
  }

  function attachBoardImageDrop(board: Board): void {
    const carriesFiles = (event: DragEvent) => Array.from(event.dataTransfer?.types ?? []).includes("Files");
    board.wrap.addEventListener("dragenter", (event) => {
      if (isReadOnly() || !api.uploadAsset || !carriesFiles(event)) return;
      event.preventDefault();
      if (board.dropDepth++ === 0) showBoardDropHighlight(board, true);
    });
    board.wrap.addEventListener("dragover", (event) => {
      if (isReadOnly() || !api.uploadAsset || !carriesFiles(event)) return;
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
    });
    board.wrap.addEventListener("dragleave", (event) => {
      if (!carriesFiles(event)) return;
      if (--board.dropDepth <= 0) {
        board.dropDepth = 0;
        showBoardDropHighlight(board, false);
      }
    });
    board.wrap.addEventListener("drop", (event) => {
      if (!carriesFiles(event)) return;
      event.preventDefault();
      event.stopPropagation();
      board.dropDepth = 0;
      showBoardDropHighlight(board, false);
      if (isReadOnly() || !api.uploadAsset) return;
      const files = Array.from(event.dataTransfer?.files ?? []);
      const img = files.find(isImageFile);
      if (!img) {
        toast(t("imageOnly"));
        return;
      }
      const rect = board.wrap.getBoundingClientRect();
      const x = Math.max(0, Math.round((event.clientX - rect.left) / view.zoom));
      const y = Math.max(0, Math.round((event.clientY - rect.top) / view.zoom));
      void uploadImageToBoard(board, img, { x, y });
    });
  }

  // ---- Boards ------------------------------------------------------------------------------

  function boardLabel(board: Board): void {
    const { view: artboard } = board;
    board.label.innerHTML = "";
    board.staleBadge = null;
    const size = artboard.height ? `${artboard.width} × ${artboard.height}` : `${artboard.width}`;
    board.badge = el("span", "dc-count");
    const n = tweakShown && board.tweakCounts ? board.tweakCounts[tweakShown] ?? 0 : 0;
    board.badge.textContent = String(n);
    board.badge.classList.toggle("dc-on", n > 0);
    board.label.append(el("b", "", artboard.title), board.badge, el("span", "", size));
    if (artboard.group) board.label.append(el("span", "", artboard.group));
    if (api.exportArtboardPng && artboard.html !== null) {
      const pngBtn = el("button", "dc-board-export");
      pngBtn.type = "button";
      pngBtn.dataset.testid = `design-canvas-export-png-${artboard.id}`;
      pngBtn.setAttribute("aria-label", `${t("exportPng")}: ${artboard.title}`);
      pngBtn.innerHTML = `${icon("camera")}<span>PNG</span>`;
      pngBtn.addEventListener("pointerdown", (event) => event.stopPropagation());
      pngBtn.addEventListener("click", (event) => {
        event.stopPropagation();
        void exportBoardPng(board, pngBtn);
      });
      board.label.append(pngBtn);
    }
  }

  function renderStaleBadge(board: Board, stale: boolean): void {
    if (stale === (board.staleBadge !== null)) return;
    board.staleBadge?.remove();
    board.staleBadge = null;
    if (!stale) return;
    const badge = el("button", "dc-board-stale");
    badge.type = "button";
    badge.dataset.testid = `design-canvas-stale-badge-${board.view.id}`;
    badge.title = t("livingBadgeHint");
    badge.setAttribute("aria-label", `${t("livingBadge")}: ${board.view.title}`);
    badge.append(el("span", "dc-living-dot"), el("span", "dc-board-stale-text", t("livingBadge")));
    badge.addEventListener("pointerdown", (event) => event.stopPropagation());
    badge.addEventListener("click", (event) => {
      event.stopPropagation();
      living.open(board.view.id);
    });
    board.label.querySelector("b")?.after(badge);
    board.staleBadge = badge;
  }

  function renderStaleBadges(): void {
    const stale = api.getLivingImpact && !isReadOnly() ? staleArtboardIds(living.getState()) : new Set<string>();
    for (const board of boards.values()) renderStaleBadge(board, stale.has(board.view.id));
  }

  function loadFrame(board: Board): void {
    board.error?.remove();
    board.error = null;
    if (board.view.html === null) {
      board.frame?.remove();
      board.frame = null;
      board.ready = false;
      const error = el("div", "dc-board-error", board.view.error ?? t("pageMissing"));
      board.error = error;
      board.wrap.append(error);
      return;
    }
    if (!board.frame) {
      const frame = el("iframe", "dc-board-frame");
      frame.setAttribute("sandbox", "allow-scripts allow-modals");
      frame.title = board.view.title;
      frame.style.width = `${board.view.width}px`;
      board.frame = frame;
      board.wrap.append(frame);
    }
    board.ready = false;
    board.frame.srcdoc = buildSrcdoc(board.view.html);
  }

  function createBoard(artboard: ArtboardView): Board {
    const wrap = el("div", "dc-board");
    wrap.dataset.board = artboard.id;
    const label = el("div", "dc-board-label");
    wrap.append(label);
    world.append(wrap);
    const board: Board = {
      view: artboard,
      wrap,
      label,
      frame: null,
      error: null,
      height: artboard.height ?? DEFAULT_PAGE_HEIGHT,
      ready: false,
      placed: null,
      selfVersion: null,
      forceReload: false,
      writing: Promise.resolve(),
      editing: false,
      tweakCounts: null,
      layers: null,
      badge: null,
      staleBadge: null,
      dropDepth: 0,
      dropBadge: null,
    };
    label.addEventListener("pointerdown", (event) => startBoardDrag(board, event));
    attachBoardImageDrop(board);
    boardLabel(board);
    loadFrame(board);
    return board;
  }

  function syncBoards(next: DesignView): void {
    const wanted = new Set(next.artboards.map((artboard) => artboard.id));
    for (const [id, board] of boards) {
      if (!wanted.has(id)) {
        board.wrap.remove();
        boards.delete(id);
      }
    }
    for (const artboard of next.artboards) {
      const existing = boards.get(artboard.id);
      if (!existing) {
        boards.set(artboard.id, createBoard(artboard));
        continue;
      }
      const ours = existing.selfVersion !== null && artboard.version === existing.selfVersion;
      const contentUnchanged =
        Boolean(existing.view.contentVersion) &&
        Boolean(artboard.contentVersion) &&
        existing.view.contentVersion === artboard.contentVersion;
      const reload =
        existing.forceReload ||
        (!ours &&
          !contentUnchanged &&
          (existing.view.version !== artboard.version || existing.view.html !== artboard.html));
      const resized = existing.view.width !== artboard.width || existing.view.height !== artboard.height;
      existing.view = artboard;
      boardLabel(existing);
      if (existing.frame) existing.frame.style.width = `${artboard.width}px`;
      if (artboard.height) existing.height = artboard.height;
      if (reload) {
        existing.forceReload = false;
        loadFrame(existing);
      }
      if (resized || reload) queueLayout();
    }
    queueLayout();
    renderStaleBadges();
    if (selection && !boards.has(selection.boardId)) selection = null;
    renderTree();
  }

  function focusBoard(boardId: string): void {
    const board = boards.get(boardId);
    if (!board?.placed) return;
    for (const other of boards.values()) other.wrap.classList.toggle("dc-focus", other === board);
    const { width, height } = viewportSize();
    const top = { ...board.placed, height: Math.min(board.placed.height, height / view.zoom) };
    setView(centerOn(view, top, width, height), true);
    setTimeout(() => board.wrap.classList.remove("dc-focus"), 1600);
  }

  // ---- Pins and comments -------------------------------------------------------------------

  function visibleComments(): Comment[] {
    return comments.filter((comment) => showResolved || isOpen(comment));
  }

  function sendPins(): void {
    const selectedId = popover?.state.kind === "existing" ? popover.state.id : null;
    for (const board of boards.values()) {
      if (!board.ready) continue;
      const pins: Pin[] = visibleComments()
        .filter((comment) => comment.anchor.artboardId === board.view.id)
        .map((comment) => ({
          id: comment.id,
          number: comment.number,
          status: comment.status,
          ...(comment.anchor.dcId ? { dcId: comment.anchor.dcId } : {}),
          path: comment.anchor.path,
          rect: comment.anchor.rect,
          ...(comment.anchor.region ? { region: comment.anchor.region } : {}),
        }));
      post(board, { type: "pins", pins, selectedId });
    }
  }

  function pending(): Comment[] {
    return comments.filter((comment) => comment.status === "pending");
  }

  function renderSide(): void {
    sideList.innerHTML = "";
    const sections: Array<[CommentStatus, string]> = [
      ["pending", t("sectionPending")],
      ["sent", t("sectionSent")],
      ["resolved", t("sectionResolved")],
    ];
    let shown = 0;
    for (const [statusName, title] of sections) {
      if (statusName === "resolved" && !showResolved) continue;
      const items = comments.filter((comment) => comment.status === statusName);
      if (items.length === 0) continue;
      sideList.append(el("div", "dc-side-section", `${title} · ${items.length}`));
      for (const comment of items) {
        shown++;
        const item = el("div", "dc-item");
        item.dataset.comment = comment.id;
        if (popover?.state.kind === "existing" && popover.state.id === comment.id) item.classList.add("dc-on");
        const head = el("div", "dc-item-head");
        const artboard = design?.artboards.find((candidate) => candidate.id === comment.anchor.artboardId);
        head.append(el("span", `dc-num ${comment.status}`, String(comment.number)), el("span", "", artboard?.title ?? comment.anchor.artboardId));
        const regionText = formatRegionBadge(comment.anchor.region, t);
        const baseMeta = comment.anchor.text || comment.anchor.dcId || `<${comment.anchor.tag}>`;
        const meta = el("div", "dc-item-meta", regionText ? `${regionText} · ${baseMeta}` : baseMeta);
        item.append(head, el("div", "dc-item-body", comment.body), meta);
        if (comment.resolution) item.append(el("div", "dc-item-meta", `✓ ${comment.resolution}`));
        item.addEventListener("click", () => revealComment(comment.id));
        sideList.append(item);
      }
    }
    if (shown === 0) sideList.append(el("div", "dc-side-empty", t(mode === "comment" ? "noCommentsYetComment" : "noCommentsYet")));

    const ro = isReadOnly();
    const count = pending().length;
    const resolution = currentTarget();
    const targetBusy =
      resolution.agent?.status === "running" ||
      resolution.agent?.status === "initializing" ||
      (!resolution.agent && (agentStatus === "running" || agentStatus === "initializing"));

    sendLabel.textContent = count
      ? resolution.agent
        ? t("sendCommentsToTarget", { count: String(count), agent: resolution.agent.title })
        : t("sendComments", { count: String(count) })
      : t("sendNone");
    sendButton.title = sendLabel.textContent ?? "";
    sendButton.hidden = ro;
    sendButton.disabled = ro || count === 0 || sending || creatingSession || !slug || !resolution.agent;
    if (ro) {
      sendHint.textContent = "";
    } else if (resolution.staleLeft) {
      sendHint.textContent = t("sendTargetStale");
    } else if (!resolution.agent) {
      sendHint.textContent = t("sendNeedLeftChat");
    } else if (targetBusy && count > 0) {
      sendHint.textContent = t("queuedHint");
    } else {
      sendHint.textContent = "";
    }

    const open = comments.filter(isOpen).length;
    commentBadge.textContent = String(open);
    commentBadge.hidden = open === 0;
    renderTweakButtons();
  }

  function refreshComments(): void {
    renderSide();
    sendPins();
    if (popover?.state.kind === "existing" && !comments.some((comment) => popover?.state.kind === "existing" && comment.id === popover.state.id)) {
      closePopover();
    } else if (popover?.state.kind === "existing") {
      renderPopover();
    }
  }

  function completeReveal(comment: Comment, board: Board, focusRect: { x: number; y: number; width: number; height: number }, popoverViewport: { x: number; y: number; width: number; height: number }): void {
    if (!board.placed) return;
    const { width, height } = viewportSize();
    setView(
      centerOn(
        view,
        { x: board.placed.x + focusRect.x, y: board.placed.y + focusRect.y, width: focusRect.width, height: focusRect.height },
        width,
        height,
      ),
      true,
    );
    openPopover({ kind: "existing", id: comment.id, boardId: board.view.id, viewport: popoverViewport, editing: false });
  }

  function revealComment(id: string): void {
    const comment = comments.find((candidate) => candidate.id === id);
    if (!comment) return;
    const board = boards.get(comment.anchor.artboardId);
    if (!board?.placed) return;
    if (pendingReveal) {
      clearTimeout(pendingReveal.timer);
      pendingReveal = null;
    }
    if (board.ready) {
      pendingReveal = {
        id: comment.id,
        boardId: board.view.id,
        timer: setTimeout(() => {
          if (pendingReveal?.id !== comment.id) return;
          pendingReveal = null;
          completeReveal(comment, board, comment.anchor.rect, comment.anchor.rect);
        }, 120),
      };
      post(board, { type: "focus-pin", id: comment.id });
      return;
    }
    completeReveal(comment, board, comment.anchor.rect, comment.anchor.rect);
  }

  // ---- Popover -----------------------------------------------------------------------------

  function closePopover(): void {
    if (!popover) return;
    popover.node.remove();
    popover = null;
    broadcast({ type: "clear-selection" });
    sendPins();
    renderSide();
  }

  function openPopover(state: Popover): void {
    if (state.kind === "new" && isReadOnly()) return;
    popover?.node.remove();
    popover = { state, node: el("div", "dc-popover") };
    popover.node.dataset.testid = "design-canvas-popover";
    popover.node.addEventListener("pointerdown", (event) => event.stopPropagation());
    popover.node.addEventListener("wheel", (event) => event.stopPropagation());
    viewport.append(popover.node);
    renderPopover();
    sendPins();
    renderSide();
  }

  function positionPopover(): void {
    if (!popover) return;
    const screen = toScreen(popover.state.boardId, popover.state.viewport);
    if (!screen) return;
    const { width, height } = viewportSize();
    const boxWidth = 300;
    const boxHeight = popover.node.offsetHeight || 160;
    const left = Math.min(Math.max(8, screen.x), Math.max(8, width - boxWidth - 8));
    let top = screen.y + screen.height + 8;
    if (top + boxHeight > height - 8) top = Math.max(8, screen.y - boxHeight - 8);
    popover.node.style.left = `${left}px`;
    popover.node.style.top = `${top}px`;
  }

  function composer(
    initial: string,
    submitLabel: string,
    onSubmit: (text: string) => Promise<void>,
    onCancel: () => void,
    onChange?: (text: string) => void,
  ): HTMLElement {
    const wrap = el("div");
    const area = el("textarea", "dc-textarea");
    area.value = initial;
    area.placeholder = t("commentPlaceholder");
    if (onChange) {
      area.addEventListener("input", () => onChange(area.value));
    }
    const row = el("div", "dc-row");
    const hint = el("span", "dc-hint", t("submitHint"));
    const cancel = button(t("cancel"), null, onCancel);
    const submit = button(submitLabel, null, () => void go(), "dc-btn dc-primary");
    async function go(): Promise<void> {
      const text = area.value.trim();
      if (!text || submit.disabled) return;
      submit.disabled = true;
      try {
        await onSubmit(text);
      } catch (error) {
        submit.disabled = false;
        fail(error);
      }
    }
    area.addEventListener("keydown", (event) => {
      event.stopPropagation();
      if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
        event.preventDefault();
        void go();
      } else if (event.key === "Escape") {
        event.preventDefault();
        onCancel();
      }
    });
    row.append(hint, cancel, submit);
    wrap.append(area, row);
    setTimeout(() => area.focus(), 0);
    return wrap;
  }

  function renderPopover(): void {
    if (!popover) return;
    const { state, node } = popover;
    node.innerHTML = "";
    if (state.kind === "new") {
      const head = el("div", "dc-popover-head");
      const target = state.picked.dcId ? state.picked.dcId : `<${state.picked.tag}>`;
      const regionBadge = formatRegionBadge(state.picked.region, t);
      head.append(el("b", "", t("newComment")), el("span", "", target));
      if (regionBadge) head.append(el("span", "dc-region-chip", regionBadge));
      const existingDraft = slug ? draftBySlug.get(slug) : null;
      const initialText =
        existingDraft && existingDraft.boardId === state.boardId && existingDraft.picked.path === state.picked.path
          ? existingDraft.text
          : "";
      const boardTitle = design?.artboards.find((a) => a.id === state.boardId)?.title ?? state.boardId;
      node.append(
        head,
        composer(
          initialText,
          t("addComment"),
          async (text) => {
            if (!slug) return;
            const comment = await api.addComment(slug, text, { artboardId: state.boardId, ...state.picked });
            comments = [...comments, comment];
            draftBySlug.delete(slug);
            options.onCommentDraftChange?.(slug, null);
            closePopover();
            refreshComments();
          },
          () => {
            if (slug) {
              draftBySlug.delete(slug);
              options.onCommentDraftChange?.(slug, null);
            }
            closePopover();
          },
          (text) => {
            if (!slug) return;
            const nextDraft: PersistedCommentDraft = { boardId: state.boardId, artboardTitle: boardTitle, picked: state.picked, text };
            draftBySlug.set(slug, nextDraft);
            options.onCommentDraftChange?.(slug, nextDraft);
          },
        ),
      );
    } else {
      const comment = comments.find((candidate) => candidate.id === state.id);
      if (!comment) return;
      const head = el("div", "dc-popover-head");
      const regionBadge = formatRegionBadge(comment.anchor.region, t);
      head.append(el("span", `dc-num ${comment.status}`, String(comment.number)), el("b", "", t(`status_${comment.status}`)));
      if (regionBadge) head.append(el("span", "dc-region-chip", regionBadge));
      head.append(el("span", "dc-spacer"), button(t("close"), "close", closePopover, "dc-btn dc-icon"));
      node.append(head);
      if (state.editing && !isReadOnly()) {
        node.append(
          composer(
            comment.body,
            t("save"),
            async (text) => {
              if (!slug) return;
              const patch = comment.status === "sent" ? { body: text, status: "pending" as const } : { body: text };
              const updated = await api.updateComment(slug, comment.id, patch);
              comments = comments.map((candidate) => (candidate.id === updated.id ? updated : candidate));
              state.editing = false;
              refreshComments();
            },
            () => {
              state.editing = false;
              renderPopover();
            },
          ),
        );
      } else {
        node.append(el("div", "dc-popover-body", comment.body));
        if (comment.resolution) node.append(el("div", "dc-resolution", `✓ ${comment.resolution}`));
        if (!isReadOnly()) {
          const row = el("div", "dc-row");
          const change = async (patch: { status: CommentStatus }) => {
            if (!slug) return;
            try {
              const updated = await api.updateComment(slug, comment.id, patch);
              comments = comments.map((candidate) => (candidate.id === updated.id ? updated : candidate));
              refreshComments();
            } catch (error) {
              fail(error);
            }
          };
          row.append(
            button(
              t("delete"),
              "trash",
              () => {
                if (!slug) return;
                api.deleteComment(slug, comment.id).then(() => {
                  comments = comments.filter((candidate) => candidate.id !== comment.id);
                  closePopover();
                  refreshComments();
                }, fail);
              },
              "dc-btn dc-icon",
            ),
            el("span", "dc-spacer"),
          );
          if (comment.status !== "resolved") {
            row.append(
              button(t("edit"), "edit", () => {
                state.editing = true;
                renderPopover();
              }),
              button(t("resolve"), "check", () => void change({ status: "resolved" })),
            );
          } else {
            row.append(button(t("reopen"), "reopen", () => void change({ status: "pending" })));
          }
          node.append(row);
        }
      }
    }
    positionPopover();
  }

  // ---- Sending -----------------------------------------------------------------------------

  async function sendComments(): Promise<void> {
    const frozenBatch = pending();
    const resolution = currentTarget();
    const frozenSlug = slug;
    const frozenEpoch = selectionEpoch;
    if (isReadOnly() || !frozenSlug || frozenBatch.length === 0 || sending || creatingSession) return;
    if (!resolution.agent) return;
    const frozenManifest = design?.manifest ?? null;
    const frozenStoragePath = design?.storagePath ?? list?.storagePath;
    const frozenTarget = resolution.agent;
    sending = true;
    renderSide();
    try {
      const prompt = commentsPrompt(frozenSlug, frozenManifest, frozenBatch, frozenStoragePath);
      const messageId = buildStableMessageId("comments", frozenSlug, [
        frozenTarget.id,
        ...frozenBatch.map((comment) => `${comment.id}:${comment.body}`),
      ]);
      const expectedBodies = Object.fromEntries(frozenBatch.map((comment) => [comment.id, comment.body]));
      await api.sendToAgent(frozenTarget.id, prompt, messageId, frozenSlug);
      let markedIds = new Set(frozenBatch.map((comment) => comment.id));
      try {
        const result = await api.markSent(
          frozenSlug,
          frozenBatch.map((comment) => comment.id),
          expectedBodies,
        );
        if (result && Array.isArray(result.markedIds)) {
          markedIds = new Set(result.markedIds);
        }
      } catch (markErr) {
        toast(t("sentMarkFailed", { agent: frozenTarget.title, error: describe(markErr) }));
        return;
      }
      if (slug === frozenSlug && selectionEpoch === frozenEpoch) {
        const now = Date.now();
        comments = comments.map((comment) => (markedIds.has(comment.id) ? { ...comment, status: "sent" as const, sentAt: now } : comment));
      }
      toast(t("sentTo", { count: String(frozenBatch.length), agent: frozenTarget.title }));
    } catch (error) {
      fail(error);
    } finally {
      creatingSession = false;
      sending = false;
      refreshComments();
    }
  }

  // ---- Modes -------------------------------------------------------------------------------

  function setMode(next: CanvasMode): void {
    if (next === "comment" && mode !== "comment") {
      const before = side.hidden ? null : sideTab === "impact" ? sideBeforeImpact : sideTab;
      setSide("comments");
      sideBeforeComment = before;
    } else if (next !== "comment" && mode === "comment" && sideBeforeComment !== undefined) {
      setSide(sideBeforeComment);
      sideBeforeComment = undefined;
    }
    mode = next;
    root.dataset.mode = mode;
    for (const [name, node] of tools) node.classList.toggle("dc-on", name === mode);
    const panning = mode === "hand" || spaceHeld;
    viewport.classList.toggle("dc-grab", panning);
    world.classList.toggle("dc-panning", panning);
    broadcast({ type: "mode", mode });
    if (mode !== "comment" && popover?.state.kind === "new") closePopover();
    renderSide();
  }

  function setGuides(on: boolean): void {
    guides = on;
    guidesButton.classList.toggle("dc-on", on);
    broadcast({ type: "guides", on });
  }

  function setSide(tab: SideTab | null): void {
    side.hidden = tab === null;
    if (tab) sideTab = tab;
    else if (sideTab === "impact") sideTab = sideBeforeImpact ?? "comments";
    side.classList.toggle("dc-side-impact", sideTab === "impact");
    commentsPane.hidden = sideTab !== "comments";
    tweaksPane.hidden = sideTab !== "tweaks";
    propertiesPane.hidden = sideTab !== "properties";
    impactPanel.node.hidden = sideTab !== "impact";
    panelButton.classList.toggle("dc-on", tab !== null);
    sideButton.classList.toggle("dc-on", sideTab === "comments");
    tweaksButton.classList.toggle("dc-on", sideTab === "tweaks");
    propertiesButton.classList.toggle("dc-on", sideTab === "properties");
    sendTweakScan();
    sendLayers();
    renderTree();
    if (tab !== "impact") living.close();
  }

  function chooseSide(tab: SideTab | null): void {
    sideBeforeComment = undefined;
    setSide(tab);
  }

  function togglePanel(): void {
    chooseSide(side.hidden ? sideTab : null);
  }

  function closeSide(): void {
    if (impactShown()) living.close();
    else chooseSide(null);
  }

  // ---- Properties --------------------------------------------------------------------------

  function propertiesShown(): boolean {
    return !side.hidden && sideTab === "properties";
  }

  function sendLayers(board?: Board): void {
    const on = propertiesShown();
    if (board) post(board, { type: "layers", on });
    else broadcast({ type: "layers", on });
  }

  function selectLayer(board: Board, id: string): void {
    if (mode !== "move") setMode("move");
    for (const other of boards.values()) if (other !== board && other.ready) post(other, { type: "select", id: null });
    post(board, { type: "select", id });
    board.frame?.focus({ preventScroll: true });
  }

  function onSelection(board: Board, node: Selection | null): void {
    if (node) {
      const before = selection && selection.boardId !== board.view.id ? boards.get(selection.boardId) : undefined;
      if (before?.ready) post(before, { type: "select", id: null });
      selection = { boardId: board.view.id, node };
    } else if (selection?.boardId === board.view.id) selection = null;
    renderTree(true);
  }

  function treeRow(depth: number, key: string, kids: boolean, onClick: () => void): HTMLElement {
    const row = el("div", "dc-tree-row");
    row.style.paddingLeft = `${6 + depth * 14}px`;
    const fold = el("button", "dc-tree-fold");
    fold.type = "button";
    fold.tabIndex = -1;
    if (kids) {
      fold.innerHTML = icon("chevron");
      fold.classList.toggle("dc-folded", folded.has(key));
      fold.addEventListener("click", (event) => {
        event.stopPropagation();
        if (folded.has(key)) folded.delete(key);
        else folded.add(key);
        renderTree();
      });
    } else fold.disabled = true;
    row.append(fold);
    row.addEventListener("click", onClick);
    return row;
  }

  function renderTree(reveal = false): void {
    if (!propertiesShown()) return;
    const scroll = tree.scrollTop;
    const hadFocus = tree.contains(doc.activeElement);
    tree.innerHTML = "";
    let named = 0;
    for (const artboard of design?.artboards ?? []) {
      const board = boards.get(artboard.id);
      if (!board) continue;
      const nodes = board.layers ?? [];
      named += nodes.length;
      const children = new Map<number, number[]>();
      nodes.forEach((node, index) => {
        const list = children.get(node.parent) ?? [];
        list.push(index);
        children.set(node.parent, list);
      });
      const head = treeRow(0, artboard.id, nodes.length > 0, () => focusBoard(artboard.id));
      head.classList.add("dc-tree-board");
      head.append(el("span", "dc-tree-name", artboard.title));
      tree.append(head);
      if (folded.has(artboard.id)) continue;
      const add = (index: number, depth: number) => {
        const node = nodes[index]!;
        const key = `${artboard.id}/${node.id}`;
        const kids = children.get(index) ?? [];
        const row = treeRow(depth, key, kids.length > 0, () => selectLayer(board, node.id));
        row.dataset.layer = key;
        row.append(el("span", "dc-tree-name", node.id), el("span", "dc-tree-tag", node.tag));
        const on = selection?.boardId === artboard.id && selection.node.id === node.id;
        row.classList.toggle("dc-on", on);
        row.addEventListener("pointerenter", () => post(board, { type: "point", id: node.id }));
        row.addEventListener("pointerleave", () => post(board, { type: "point", id: null }));
        tree.append(row);
        if (!folded.has(key)) for (const kid of kids) add(kid, depth + 1);
      };
      for (const rootNode of children.get(-1) ?? []) add(rootNode, 1);
    }
    if (named === 0 && (design?.artboards.length ?? 0) > 0) tree.append(el("div", "dc-side-empty", t("noLayers")));
    if (hadFocus) root.focus({ preventScroll: true });
    renderProps();
    tree.scrollTop = scroll;
    if (reveal) tree.querySelector<HTMLElement>(".dc-tree-row.dc-on")?.scrollIntoView?.({ block: "nearest" });
  }

  function renderProps(): void {
    props.innerHTML = "";
    props.hidden = !selection;
    if (!selection) return;
    const { node } = selection;
    const styleVal = (name: string) => (node.styles[name] ?? "").replace(/\d+\.\d{2,}/g, (n) => String(Math.round(Number(n) * 10) / 10));
    const round = (n: number) => String(Math.round(n));
    const head = el("div", "dc-props-head");
    head.append(el("span", "", node.id), el("span", "dc-tree-tag", node.tag));
    const grid = el("div", "dc-props-grid");
    const row = (key: string, value: string, swatch?: string) => {
      if (!value) return;
      const cell = el("span", "dc-props-value");
      if (swatch) {
        const chip = el("span", "dc-swatch");
        chip.style.background = swatch;
        cell.append(chip);
      }
      cell.append(doc.createTextNode(value));
      grid.append(el("span", "dc-props-label", t(key)), cell);
    };
    const blank = (value: string) => !value || /^(0px\s*)+$/.test(value) || value === "rgba(0, 0, 0, 0)" || value === "transparent";
    row("propPosition", `${round(node.rect.x)}, ${round(node.rect.y)}`);
    row("propSize", `${round(node.rect.width)} × ${round(node.rect.height)}`);
    row("propText", node.text);
    const family = (styleVal("font-family").split(",")[0] ?? "").replace(/["']/g, "").trim();
    row("propFont", [family, styleVal("font-size"), styleVal("font-weight")].filter(Boolean).join(" · "));
    if (styleVal("line-height") !== "normal") row("propLineHeight", styleVal("line-height"));
    row("propColor", styleVal("color"), styleVal("color"));
    if (!blank(styleVal("background-color"))) row("propBackground", styleVal("background-color"), styleVal("background-color"));
    if (!blank(styleVal("padding"))) row("propPadding", styleVal("padding"));
    if (!blank(styleVal("margin"))) row("propMargin", styleVal("margin"));
    if (!blank(styleVal("border-radius"))) row("propRadius", styleVal("border-radius"));
    if (styleVal("opacity") && styleVal("opacity") !== "1") row("propOpacity", styleVal("opacity"));
    row("propDisplay", styleVal("display"));
    props.append(head, grid);
  }

  function handleKey(key: string, meta: boolean, shift: boolean): boolean {
    if (meta && (key === "=" || key === "+")) zoomStep(1);
    else if (meta && key === "-") zoomStep(-1);
    else if (meta && key === "0") fit();
    else if (shift && (key === "G" || key === "g")) setGuides(!guides);
    else if (meta && (key === "z" || key === "Z")) void (shift ? redo() : undo());
    else if (!meta && !shift && key === "v") setMode("move");
    else if (!meta && !shift && key === "h") setMode("hand");
    else if (!meta && !shift && key === "c") setMode("comment");
    else if (!meta && !shift && key === "p") setMode("preview");
    else if (key === "Escape") {
      if (menu) closeMenu();
      else if (modal) closeModal();
      else if (popover) closePopover();
      else if (mode === "comment") setMode("move");
      else if (impactShown()) living.close();
      else return false;
    } else return false;
    return true;
  }

  // ---- Moving & Editing --------------------------------------------------------------------

  function bumpSlugGeneration(targetSlug: string): void {
    slugGeneration.set(targetSlug, (slugGeneration.get(targetSlug) ?? 0) + 1);
  }

  function trackWrite<T>(targetSlug: string, promise: Promise<T>): Promise<T> {
    writeGenBySlug.set(targetSlug, (writeGenBySlug.get(targetSlug) ?? 0) + 1);
    const prev = writesBySlug.get(targetSlug) ?? Promise.resolve();
    const settled = promise.then(
      () => undefined,
      () => undefined,
    );
    const tail = prev.then(() => settled);
    writesBySlug.set(targetSlug, tail);
    void tail.finally(() => {
      if (writesBySlug.get(targetSlug) === tail) writesBySlug.delete(targetSlug);
    });
    return promise;
  }

  function writePage(
    targetSlug: string,
    board: Board,
    write: (expected: string) => Promise<{ source: string; version: string }>,
    revert: () => void,
    errors: { conflict: string; failed: string },
    originEpoch = selectionEpoch,
  ): Promise<boolean> {
    const writeGen = slugGeneration.get(targetSlug) ?? 0;
    const run = async (): Promise<boolean> => {
      if (
        !targetSlug ||
        deletingSlugs.has(targetSlug) ||
        (slugGeneration.get(targetSlug) ?? 0) !== writeGen ||
        options.readOnly ||
        list?.readOnly ||
        (slug === targetSlug && design?.readOnly)
      ) {
        return false;
      }
      try {
        const result = await write(board.view.source);
        board.view = { ...board.view, source: result.source };
        board.selfVersion = result.version;
        return true;
      } catch (error) {
        if (slug === targetSlug && selectionEpoch === originEpoch) revert();
        const message = describe(error);
        toast(/changed on disk/.test(message) ? t(errors.conflict, { file: board.view.file }) : t(errors.failed, { error: message }));
        if (slug === targetSlug && selectionEpoch === originEpoch) void loadDesign();
        return false;
      }
    };
    const next = board.writing.then(run, run);
    board.writing = next.then(() => undefined);
    return trackWrite(targetSlug, next);
  }

  function writeElement(
    targetSlug: string,
    board: Board,
    dcId: string,
    stylePatch: MoveStyle,
    revert: MoveStyle,
    originEpoch = selectionEpoch,
  ): Promise<boolean> {
    return writePage(
      targetSlug,
      board,
      (expected) => api.moveElement(targetSlug, board.view.id, dcId, stylePatch, expected),
      () => post(board, { type: "set-style", dcId, style: revert }),
      { conflict: "moveConflict", failed: "moveFailed" },
      originEpoch,
    );
  }

  function writeText(
    targetSlug: string,
    board: Board,
    target: TextTarget,
    from: string,
    to: string,
    originEpoch = selectionEpoch,
  ): Promise<boolean> {
    return writePage(
      targetSlug,
      board,
      (expected) => api.editText(targetSlug, board.view.id, target, from, to, expected),
      () => post(board, { type: "set-text", target, text: from }),
      { conflict: "textConflict", failed: "textFailed" },
      originEpoch,
    );
  }

  async function textEdited(board: Board, target: TextTarget, before: string, after: string): Promise<void> {
    const targetSlug = slug;
    if (!targetSlug || deletingSlugs.has(targetSlug) || isReadOnly()) return;
    const originEpoch = selectionEpoch;
    if (await writeText(targetSlug, board, target, before, after, originEpoch)) {
      if (!destroyed && slug === targetSlug && selectionEpoch === originEpoch) {
        undoStack.push({ kind: "text", slug: targetSlug, boardId: board.view.id, target, before, after });
        redoStack.length = 0;
      }
    }
  }

  function queueMove(board: Board, dcId: string, before: MoveStyle, after: MoveStyle): void {
    const targetSlug = slug;
    if (!targetSlug || deletingSlugs.has(targetSlug) || isReadOnly()) return;
    const originEpoch = selectionEpoch;
    const key = `${targetSlug}\u0000${board.view.id}\u0000${dcId}`;
    const existing = pendingMoves.get(key);
    if (existing) clearTimeout(existing.timer);
    const entry = {
      slug: targetSlug,
      originEpoch: existing?.originEpoch ?? originEpoch,
      board,
      dcId,
      before: existing?.before ?? before,
      after,
      timer: setTimeout(() => void flush(key), 250),
    };
    pendingMoves.set(key, entry);
  }

  async function flush(key: string): Promise<void> {
    const entry = pendingMoves.get(key);
    if (!entry) return;
    clearTimeout(entry.timer);
    pendingMoves.delete(key);
    if (await writeElement(entry.slug, entry.board, entry.dcId, entry.after, entry.before, entry.originEpoch)) {
      if (!destroyed && slug === entry.slug && selectionEpoch === entry.originEpoch) {
        undoStack.push({
          kind: "element",
          slug: entry.slug,
          boardId: entry.board.view.id,
          dcId: entry.dcId,
          before: entry.before,
          after: entry.after,
        });
        redoStack.length = 0;
      }
    }
  }

  function flushPendingEditsFor(targetSlug: string): void {
    for (const [key, entry] of [...pendingMoves.entries()]) {
      if (entry.slug === targetSlug) void flush(key);
    }
    void flushPendingTweakSave(targetSlug);
  }

  interface SuspendedEdits {
    slug: string;
    moves: Array<{ key: string; originEpoch: number; board: Board; dcId: string; before: MoveStyle; after: MoveStyle }>;
    tweak: { slug: string; values: TweakValues } | null;
  }

  function suspendPendingEditsFor(targetSlug: string): SuspendedEdits {
    const moves: SuspendedEdits["moves"] = [];
    for (const [key, entry] of [...pendingMoves.entries()]) {
      if (entry.slug !== targetSlug) continue;
      clearTimeout(entry.timer);
      pendingMoves.delete(key);
      moves.push({
        key,
        originEpoch: entry.originEpoch,
        board: entry.board,
        dcId: entry.dcId,
        before: entry.before,
        after: entry.after,
      });
    }
    const tweak = cancelPendingTweakSave(targetSlug);
    return { slug: targetSlug, moves, tweak };
  }

  function restorePendingEdits(suspended: SuspendedEdits): void {
    for (const item of suspended.moves) {
      if (pendingMoves.has(item.key)) continue;
      if (slug === suspended.slug && !destroyed) {
        pendingMoves.set(item.key, {
          slug: suspended.slug,
          originEpoch: item.originEpoch,
          board: item.board,
          dcId: item.dcId,
          before: item.before,
          after: item.after,
          timer: setTimeout(() => void flush(item.key), 250),
        });
      } else {
        void writeElement(suspended.slug, item.board, item.dcId, item.after, item.before, item.originEpoch);
      }
    }
    if (suspended.tweak) {
      if (slug === suspended.slug && !destroyed && !pendingTweakSave) {
        const targetSlug = suspended.tweak.slug;
        pendingTweakSave = {
          slug: targetSlug,
          values: suspended.tweak.values,
          timer: setTimeout(() => {
            void flushPendingTweakSave(targetSlug);
          }, 400),
        };
      } else {
        void persistTweaks(suspended.tweak.slug, suspended.tweak.values);
      }
    }
  }

  function discardPendingEditsFor(targetSlug: string): void {
    void suspendPendingEditsFor(targetSlug);
  }

  async function applyEntry(entry: UndoEntry, sideKind: "before" | "after", originEpoch: number): Promise<boolean> {
    if (entry.slug !== slug || selectionEpoch !== originEpoch || deletingSlugs.has(entry.slug) || isReadOnly()) return false;
    const targetSlug = entry.slug;
    const board = boards.get(entry.boardId);
    if (!board) return false;
    if (entry.kind === "element") {
      const stylePatch = entry[sideKind];
      post(board, { type: "set-style", dcId: entry.dcId, style: stylePatch as Record<string, string> });
      return writeElement(targetSlug, board, entry.dcId, stylePatch, sideKind === "before" ? entry.after : entry.before, originEpoch);
    }
    if (entry.kind === "text") {
      const [from, to] = sideKind === "before" ? [entry.after, entry.before] : [entry.before, entry.after];
      post(board, { type: "set-text", target: entry.target, text: to });
      return writeText(targetSlug, board, entry.target, from, to, originEpoch);
    }
    if (entry.kind === "inserted-image") {
      if (sideKind === "before" && api.removeInsertedImage) {
        const ok = await writePage(
          targetSlug,
          board,
          (expected) => api.removeInsertedImage!(targetSlug, board.view.id, entry.dcId, expected),
          () => {},
          { conflict: "moveConflict", failed: "moveFailed" },
          originEpoch,
        );
        if (ok && !destroyed && slug === targetSlug && selectionEpoch === originEpoch) {
          board.forceReload = true;
          void loadDesign();
        }
        return ok;
      }
      return false;
    }
    const position = entry[sideKind];
    const writeGen = slugGeneration.get(targetSlug) ?? 0;
    try {
      if (deletingSlugs.has(targetSlug) || (slugGeneration.get(targetSlug) ?? 0) !== writeGen) return false;
      await trackWrite(targetSlug, api.moveArtboard(targetSlug, entry.boardId, position));
      if (!destroyed && slug === targetSlug && selectionEpoch === originEpoch) setBoardPosition(board, position);
      return true;
    } catch (error) {
      toast(t("moveFailed", { error: describe(error) }));
      return false;
    }
  }

  async function undo(): Promise<void> {
    if (!slug || deletingSlugs.has(slug) || isReadOnly()) return;
    const originEpoch = selectionEpoch;
    const entry = undoStack.pop();
    if (!entry) return;
    if (await applyEntry(entry, "before", originEpoch)) {
      if (entry.kind !== "inserted-image" && !destroyed && slug === entry.slug && selectionEpoch === originEpoch) {
        redoStack.push(entry);
      }
    }
  }

  async function redo(): Promise<void> {
    if (!slug || deletingSlugs.has(slug) || isReadOnly()) return;
    const originEpoch = selectionEpoch;
    const entry = redoStack.pop();
    if (!entry) return;
    if (await applyEntry(entry, "after", originEpoch)) {
      if (!destroyed && slug === entry.slug && selectionEpoch === originEpoch) undoStack.push(entry);
    }
  }

  function setBoardPosition(board: Board, position: { x: number; y: number } | null): void {
    const { x: _x, y: _y, ...rest } = board.view;
    board.view = position ? { ...rest, x: position.x, y: position.y } : rest;
    queueLayout();
  }

  function startBoardDrag(board: Board, event: PointerEvent): void {
    if (event.button !== 0) return;
    event.stopPropagation();
    const dragSlug = slug;
    const originEpoch = selectionEpoch;
    if (mode !== "move" || !board.placed || !dragSlug || deletingSlugs.has(dragSlug) || isReadOnly()) {
      if (mode !== "hand") focusBoard(board.view.id);
      return;
    }
    event.preventDefault();
    const start = { x: board.placed.x, y: board.placed.y };
    const before = board.view.x !== undefined && board.view.y !== undefined ? { x: board.view.x, y: board.view.y } : null;
    const from = { x: event.clientX, y: event.clientY };
    let moved = false;
    board.label.setPointerCapture(event.pointerId);
    world.classList.add("dc-panning");
    const move = (next: PointerEvent) => {
      const dx = (next.clientX - from.x) / view.zoom;
      const dy = (next.clientY - from.y) / view.zoom;
      if (!moved && Math.abs(dx) + Math.abs(dy) < 3 / view.zoom) return;
      moved = true;
      if (!board.placed) return;
      board.placed = { ...board.placed, x: Math.round(start.x + dx), y: Math.round(start.y + dy) };
      board.wrap.style.left = `${board.placed.x}px`;
      board.wrap.style.top = `${board.placed.y}px`;
      positionPopover();
    };
    const up = () => {
      board.label.removeEventListener("pointermove", move);
      board.label.removeEventListener("pointerup", up);
      board.label.removeEventListener("pointercancel", up);
      if (mode !== "hand" && !spaceHeld) world.classList.remove("dc-panning");
      if (!moved) {
        focusBoard(board.view.id);
        return;
      }
      if (!board.placed || slug !== dragSlug || selectionEpoch !== originEpoch || deletingSlugs.has(dragSlug)) return;
      const after = { x: board.placed.x, y: board.placed.y };
      userMoved = true;
      setBoardPosition(board, after);
      void trackWrite(
        dragSlug,
        api.moveArtboard(dragSlug, board.view.id, after).then(
          () => {
            if (!destroyed && slug === dragSlug && selectionEpoch === originEpoch) {
              undoStack.push({ kind: "artboard", slug: dragSlug, boardId: board.view.id, before, after });
              redoStack.length = 0;
            }
          },
          (error) => {
            if (!destroyed && slug === dragSlug && selectionEpoch === originEpoch) setBoardPosition(board, before);
            toast(t("moveFailed", { error: describe(error) }));
          },
        ),
      );
    };
    board.label.addEventListener("pointermove", move);
    board.label.addEventListener("pointerup", up);
    board.label.addEventListener("pointercancel", up);
  }

  // ---- Tweaks ------------------------------------------------------------------------------

  function declaredTweaks(): Tweak[] {
    return design?.manifest?.tweaks ?? [];
  }

  const sentVars = new Set<string>();

  function sendTweaks(board?: Board): void {
    const vars: Record<string, string> = Object.fromEntries([...sentVars].map((name) => [name, ""]));
    Object.assign(vars, overrides(declaredTweaks(), tweakValues));
    for (const name of Object.keys(vars)) sentVars.add(name);
    if (board) post(board, { type: "tweaks", vars });
    else broadcast({ type: "tweaks", vars });
  }

  function colorHex(value: string): string | null {
    const short = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/i.exec(value);
    if (short) return `#${short[1]}${short[1]}${short[2]}${short[2]}${short[3]}${short[3]}`.toLowerCase();
    return /^#[0-9a-f]{6}$/i.test(value) ? value.toLowerCase() : null;
  }

  function tweakRow(tweak: Tweak): HTMLElement {
    const ro = isReadOnly();
    const row = el("div", "dc-tweak");
    row.dataset.tweak = tweak.id;
    const head = el("div", "dc-tweak-head");
    const valueLabel = el("span", "dc-tweak-value");
    head.append(el("span", "dc-tweak-name", tweak.label), valueLabel);
    row.append(head);
    const show = (value: TweakValue) => {
      valueLabel.textContent = tweak.type === "toggle" ? "" : formatValue(tweak, value);
      row.classList.toggle("dc-changed", value !== tweak.default);
    };
    const rowSlug = slug;
    const rowEpoch = selectionEpoch;
    const value = effectiveValue(tweak, tweakValues);
    show(value);
    const change = (next: TweakValue) => {
      if (ro || !rowSlug || slug !== rowSlug || selectionEpoch !== rowEpoch) return null;
      const checked = setTweak(tweak, next);
      if (checked !== null) show(checked);
      return checked;
    };
    if (tweak.type === "color") {
      const wrap = el("div", "dc-tweak-color");
      const swatch = el("input");
      swatch.type = "color";
      swatch.disabled = ro;
      swatch.value = colorHex(String(value)) ?? "#000000";
      const field = el("input", "dc-input");
      field.value = String(value);
      field.disabled = ro;
      field.spellcheck = false;
      swatch.addEventListener("input", () => {
        field.value = swatch.value;
        change(swatch.value);
      });
      field.addEventListener("change", () => {
        const checked = change(field.value.trim());
        if (checked === null) field.value = String(effectiveValue(tweak, tweakValues));
        else swatch.value = colorHex(String(checked)) ?? swatch.value;
      });
      wrap.append(swatch, field);
      row.append(wrap);
    } else if (tweak.type === "range") {
      const range = el("input", "dc-range");
      range.type = "range";
      range.disabled = ro;
      range.min = String(tweak.min);
      range.max = String(tweak.max);
      range.step = String(tweak.step ?? "any");
      range.value = String(value);
      range.addEventListener("input", () => change(Number(range.value)));
      row.append(range);
    } else if (tweak.type === "toggle") {
      const label = el("label", "dc-switch");
      const box = el("input");
      box.type = "checkbox";
      box.disabled = ro;
      box.checked = value === true;
      box.addEventListener("change", () => change(box.checked));
      label.append(box, el("span"));
      head.append(label);
    } else if (tweak.options.length <= 4) {
      const group = el("div", "dc-segments");
      const buttons = tweak.options.map((option) => {
        const node = button(
          option.label,
          null,
          () => {
            if (change(option.value) === null) return;
            for (const other of buttons) other.classList.toggle("dc-on", other === node);
          },
          "dc-segment",
        );
        node.disabled = ro;
        node.classList.toggle("dc-on", option.value === value);
        return node;
      });
      group.append(...buttons);
      row.append(group);
    } else {
      const select = el("select", "dc-select");
      select.disabled = ro;
      for (const option of tweak.options) {
        const node = el("option", "", option.label);
        node.value = option.value;
        select.append(node);
      }
      select.value = String(value);
      select.addEventListener("change", () => change(select.value));
      row.append(select);
    }
    const uses = el("div", "dc-tweak-uses");
    row.append(uses);
    tweakRows.set(tweak.var, { row, uses, tweak });
    row.addEventListener("mouseenter", () => showTweak(tweak.var));
    row.addEventListener("mouseleave", () => {
      if (!tweakDragging) showTweak(null);
    });
    row.addEventListener("pointerdown", (event) => {
      if ((event.target as HTMLElement).closest("input")) tweakDragging = true;
    });
    return row;
  }

  function renderTweakButtons(): void {
    const ro = isReadOnly();
    const tweaks = declaredTweaks();
    const changed = Object.keys(prune(tweaks, tweakValues)).length > 0;
    const resolution = currentTarget();
    const targetBusy =
      resolution.agent?.status === "running" ||
      resolution.agent?.status === "initializing";
    resetButton.disabled = ro || !changed;
    applyButton.textContent = t("applyTweaks");
    applyButton.disabled = ro || !changed || creatingSession || !resolution.agent;
    tweakActions.hidden = ro || tweaks.length === 0;
    suggestButton.hidden = ro;
    suggestButton.disabled = ro || !slug || !design?.manifest || !resolution.agent;
    if (ro) tweakHint.textContent = "";
    else if (resolution.staleLeft) tweakHint.textContent = t("sendTargetStale");
    else if (!resolution.agent) tweakHint.textContent = t("sendNeedLeftChat");
    else if (targetBusy) tweakHint.textContent = t("queuedHint");
    else tweakHint.textContent = tweaks.length ? t("tweaksHint") : "";
  }

  function renderTweaks(force = false): void {
    const tweaks = declaredTweaks();
    const signature = JSON.stringify([tweaks, tweakValues, isReadOnly(), design?.artboards.map((artboard) => artboard.version)]);
    if (force || signature !== tweaksRendered) {
      tweaksRendered = signature;
      tweakList.innerHTML = "";
      tweakRows.clear();
      if (tweaks.length === 0) tweakList.append(el("div", "dc-side-empty", t("tweaksEmpty")));
      for (const tweak of tweaks) tweakList.append(tweakRow(tweak));
      renderUses();
    }
    renderTweakButtons();
  }

  function countText(kind: "elements" | "artboards" | "openComments", n: number): string {
    return t(`${kind}_${n === 1 ? "one" : "other"}`, { count: String(n) });
  }

  function renderUses(): void {
    for (const { row, uses, tweak } of tweakRows.values()) {
      const reported = [...boards.values()].filter((board) => board.tweakCounts && tweak.var in board.tweakCounts);
      let total = 0;
      let onBoards = 0;
      for (const board of reported) {
        const n = board.tweakCounts![tweak.var]!;
        total += n;
        if (n > 0) onBoards++;
      }
      const unused = reported.length
        ? total === 0
        : !design?.artboards.some((artboard) => artboard.html !== null && usesVariable(artboard.html, tweak.var));
      uses.className = unused ? "dc-tweak-warn" : "dc-tweak-uses";
      uses.textContent = unused
        ? t("tweakUnused", { var: tweak.var })
        : reported.length
          ? `${countText("elements", total)} · ${countText("artboards", onBoards)}`
          : "";
      row.classList.toggle("dc-linked", tweakHoverNames.includes(tweak.var));
    }
  }

  function tweaksVisible(): boolean {
    return !side.hidden && sideTab === "tweaks" && declaredTweaks().length > 0;
  }

  function sendTweakScan(board?: Board): void {
    const names = tweaksVisible() ? declaredTweaks().map((tweak) => tweak.var) : [];
    if (!names.length) {
      tweakHoverNames = [];
      showTweak(null);
    }
    if (board) post(board, { type: "tweak-scan", names });
    else broadcast({ type: "tweak-scan", names });
  }

  function refreshBadges(): void {
    for (const board of boards.values()) {
      if (!board.badge) continue;
      const n = tweakShown && board.tweakCounts ? board.tweakCounts[tweakShown] ?? 0 : 0;
      board.badge.textContent = String(n);
      board.badge.classList.toggle("dc-on", n > 0);
    }
  }

  function showTweak(name: string | null): void {
    if (tweakShown === name) return;
    tweakShown = name;
    broadcast({ type: "tweak-show", name });
    refreshBadges();
  }

  function cancelPendingTweakSave(targetSlug?: string): { slug: string; values: TweakValues } | null {
    if (!pendingTweakSave) return null;
    if (targetSlug !== undefined && pendingTweakSave.slug !== targetSlug) return null;
    const saved = pendingTweakSave;
    clearTimeout(saved.timer);
    pendingTweakSave = null;
    return { slug: saved.slug, values: saved.values };
  }

  function flushPendingTweakSave(targetSlug?: string): Promise<boolean> {
    const pending = cancelPendingTweakSave(targetSlug);
    if (!pending) return Promise.resolve(false);
    return persistTweaks(pending.slug, pending.values);
  }

  function setTweak(tweak: Tweak, value: TweakValue): TweakValue | null {
    const targetSlug = slug;
    if (!targetSlug || !design || design.slug !== targetSlug || deletingSlugs.has(targetSlug) || isReadOnly()) return null;
    if (!declaredTweaks().some((candidate) => candidate.id === tweak.id)) return null;
    const checked = checkValue(tweak, value);
    if (checked === null) return null;
    tweakValues = { ...tweakValues, [tweak.id]: checked };
    tweaksRendered = JSON.stringify([declaredTweaks(), tweakValues, isReadOnly(), design?.artboards.map((artboard) => artboard.version)]);
    sendTweaks();
    renderTweakButtons();
    const snapshot = prune(declaredTweaks(), tweakValues);
    if (pendingTweakSave && pendingTweakSave.slug !== targetSlug) {
      void flushPendingTweakSave(pendingTweakSave.slug);
    } else {
      cancelPendingTweakSave(targetSlug);
    }
    pendingTweakSave = {
      slug: targetSlug,
      values: snapshot,
      timer: setTimeout(() => {
        void flushPendingTweakSave(targetSlug);
      }, 400),
    };
    return checked;
  }

  function persistTweaks(targetSlug: string, values: TweakValues): Promise<boolean> {
    if (!targetSlug || deletingSlugs.has(targetSlug) || options.readOnly || list?.readOnly || (slug === targetSlug && design?.readOnly)) {
      return Promise.resolve(false);
    }
    const writeGen = slugGeneration.get(targetSlug) ?? 0;
    tweaksInFlightBySlug.set(targetSlug, (tweaksInFlightBySlug.get(targetSlug) ?? 0) + 1);
    const run = async (): Promise<boolean> => {
      try {
        if (deletingSlugs.has(targetSlug) || (slugGeneration.get(targetSlug) ?? 0) !== writeGen) return false;
        await api.saveTweaks(targetSlug, values);
        return true;
      } catch (error) {
        toast(t("tweaksSaveFailed", { error: describe(error) }));
        return false;
      } finally {
        const remaining = (tweaksInFlightBySlug.get(targetSlug) ?? 1) - 1;
        if (remaining <= 0) tweaksInFlightBySlug.delete(targetSlug);
        else tweaksInFlightBySlug.set(targetSlug, remaining);
      }
    };
    const prev = tweakSavingBySlug.get(targetSlug) ?? Promise.resolve();
    const next = prev.then(run, run);
    const tail = next.then(() => undefined);
    tweakSavingBySlug.set(targetSlug, tail);
    void tail.finally(() => {
      if (tweakSavingBySlug.get(targetSlug) === tail) tweakSavingBySlug.delete(targetSlug);
    });
    return trackWrite(targetSlug, next);
  }

  async function resetTweaks(): Promise<void> {
    const targetSlug = slug;
    if (!targetSlug || !design || design.slug !== targetSlug || deletingSlugs.has(targetSlug) || isReadOnly()) return;
    const snapshot = prune(declaredTweaks(), {});
    cancelPendingTweakSave(targetSlug);
    tweakValues = {};
    sendTweaks();
    renderTweaks(true);
    await persistTweaks(targetSlug, snapshot);
  }

  async function applyTweaks(): Promise<void> {
    const resolution = currentTarget();
    const frozenSlug = slug;
    const frozenManifest = design?.manifest ?? null;
    const frozenValues = { ...tweakValues };
    const frozenStoragePath = design?.storagePath ?? list?.storagePath;
    if (isReadOnly() || !frozenSlug || deletingSlugs.has(frozenSlug) || !frozenManifest || creatingSession) return;
    if (!resolution.agent) return;
    const frozenTarget = resolution.agent;
    applyButton.disabled = true;
    try {
      cancelPendingTweakSave(frozenSlug);
      const saved = await persistTweaks(frozenSlug, prune(frozenManifest.tweaks ?? [], frozenValues));
      if (!saved) return;
      const prompt = applyTweaksPrompt(frozenSlug, frozenManifest, frozenValues, frozenStoragePath);
      const messageId = buildStableMessageId("tweaks-apply", frozenSlug, [
        frozenTarget.id,
        JSON.stringify(frozenValues),
      ]);
      await api.sendToAgent(frozenTarget.id, prompt, messageId, frozenSlug);
      toast(t("tweaksApplying"));
    } catch (error) {
      fail(error);
    } finally {
      creatingSession = false;
      renderTweakButtons();
    }
  }

  async function suggestTweaks(): Promise<void> {
    const resolution = currentTarget();
    const frozenSlug = slug;
    const frozenManifest = design?.manifest ?? null;
    const frozenVersion = design?.version ?? "0";
    const frozenStoragePath = design?.storagePath ?? list?.storagePath;
    if (isReadOnly() || !frozenSlug || !resolution.agent) return;
    const frozenTarget = resolution.agent;
    suggestButton.disabled = true;
    try {
      const prompt = tweaksPrompt(frozenSlug, frozenManifest, frozenStoragePath);
      const messageId = buildStableMessageId("tweaks-suggest", frozenSlug, [frozenTarget.id, frozenVersion]);
      await api.sendToAgent(frozenTarget.id, prompt, messageId, frozenSlug);
      toast(t("tweaksAsked"));
    } catch (error) {
      fail(error);
    } finally {
      renderTweakButtons();
    }
  }

  // ---- Designs -----------------------------------------------------------------------------

  function clearBoards(): void {
    for (const board of boards.values()) board.wrap.remove();
    boards.clear();
    closePopover();
  }

  function showBanner(message: string | null): void {
    banner?.remove();
    banner = null;
    if (!message) return;
    banner = el("div", "dc-banner", message);
    viewport.append(banner);
  }

  function renderPicker(): void {
    const designs = list?.designs ?? [];
    const current = designs.find((summary) => summary.slug === slug);
    const title = current
      ? current.error
        ? `${current.slug} ⚠`
        : current.title
      : design?.manifest?.title ?? (slug ? slug : t("designPicker"));
    pickerLabel.textContent = title;
    const reportedTitle = current ? current.title : design?.manifest?.title ?? null;
    if (reportedTitle !== lastReportedTitle) {
      lastReportedTitle = reportedTitle;
      options.onTitleChange?.(reportedTitle);
    }
    picker.hidden = designs.length === 0 && !api.listAllDesigns;
    if (menu) renderMenu();
  }

  // ---- Design menu -------------------------------------------------------------------------

  async function refreshCatalog(allowRemoteRefresh: boolean): Promise<void> {
    if (!api.listAllDesigns) return;
    const now = Date.now();
    const shouldRefreshRemote = allowRemoteRefresh && now - lastCatalogRemoteRefreshAt > 45_000;
    if (shouldRefreshRemote) lastCatalogRemoteRefreshAt = now;
    try {
      const next = await api.listAllDesigns({
        refreshRemote: shouldRefreshRemote,
        onRemoteRefreshed: (fresh) => {
          if (destroyed) return;
          catalogSnapshot = fresh;
          if (menu) renderMenu();
        },
      });
      if (destroyed) return;
      catalogSnapshot = next;
      if (menu) renderMenu();
    } catch {
      // Non-blocking catalog refresh; keep current workspace designs available.
    }
  }

  function openMenu(): void {
    closeMenu();
    menuRenaming = null;
    menuAsking = null;
    menuQuery = "";
    menu = el("div", "dc-menu");
    menu.setAttribute("role", "menu");
    menu.dataset.testid = "design-canvas-menu";
    menu.addEventListener("pointerdown", (event) => event.stopPropagation());
    menu.addEventListener("keydown", menuKey);
    root.append(menu);
    renderMenu();
    const at = picker.getBoundingClientRect();
    const box = root.getBoundingClientRect();
    menu.style.left = `${at.left - box.left}px`;
    menu.style.top = `${at.bottom - box.top + 4}px`;
    picker.classList.add("dc-on");
    picker.setAttribute("aria-expanded", "true");
    void refreshCatalog(true);
    (menu.querySelector<HTMLElement>(".dc-current .dc-menu-pick") ?? menu.querySelector<HTMLElement>(".dc-menu-pick"))?.focus();
  }

  function closeMenu(): void {
    closeRowMenu();
    closeModelMenus();
    if (!menu) return;
    menu.remove();
    menu = null;
    menuRenaming = null;
    menuAsking = null;
    picker.classList.remove("dc-on");
    picker.setAttribute("aria-expanded", "false");
  }

  function titleOf(summary: DesignSummary): string {
    return summary.error ? summary.slug : summary.title;
  }

  function menuRow(summary: DesignSummary, catalogEntry?: CatalogDesignEntry): HTMLElement {
    const current = summary.slug === slug;
    const item = el("div", "dc-menu-item");
    item.dataset.design = summary.slug;
    item.dataset.currentStorage = "true";
    item.classList.toggle("dc-current", current);
    item.classList.toggle("dc-open", rowMenu?.slug === summary.slug);
    const mark = el("span", "dc-menu-icon");

    if (menuAsking === summary.slug) {
      item.classList.add("dc-asking");
      mark.innerHTML = icon("alert");
      const no = button(
        t("cancel"),
        null,
        () => {
          menuAsking = null;
          renderMenu();
        },
        "dc-btn dc-mini",
      );
      const yes = button(t("deleteConfirm"), null, () => void deleteFromMenu(summary, yes), "dc-btn dc-mini dc-mini-danger");
      item.append(mark, el("span", "dc-menu-title", t("deleteDesignTitle", { title: titleOf(summary) })), no, yes);
      setTimeout(() => yes.focus(), 0);
      return item;
    }

    if (current) mark.innerHTML = icon("check");
    if (menuRenaming === summary.slug) {
      item.classList.add("dc-renaming");
      const field = el("input", "dc-menu-field");
      field.value = titleOf(summary);
      field.setAttribute("aria-label", t("renameDesign"));
      let done = false;
      const finish = (keep: boolean) => {
        if (done) return;
        done = true;
        const title = field.value.trim();
        menuRenaming = null;
        if (keep && title && title !== titleOf(summary)) void renameFromMenu(summary, title);
        else renderMenu();
      };
      field.addEventListener("keydown", (event) => {
        event.stopPropagation();
        if (event.key === "Enter") {
          event.preventDefault();
          finish(true);
        } else if (event.key === "Escape") {
          event.preventDefault();
          finish(false);
          menu?.querySelector<HTMLElement>(`[data-design="${summary.slug}"] .dc-menu-pick`)?.focus();
        }
      });
      field.addEventListener("blur", () => finish(true));
      item.append(mark, field);
      setTimeout(() => {
        field.focus();
        field.select();
      }, 0);
      return item;
    }

    const pick = el("button", "dc-menu-pick");
    pick.type = "button";
    pick.setAttribute("role", "menuitemradio");
    pick.setAttribute("aria-checked", String(current));
    pick.append(mark, el("span", "dc-menu-title", titleOf(summary)));
    pick.addEventListener("click", () => {
      closeMenu();
      if (current) return;
      if (api.openCatalogDesign) {
        const localEntry: CatalogDesignEntry = catalogEntry ?? {
          cardId: `local:current:${summary.slug}`,
          slug: summary.slug,
          designId: summary.designId ?? null,
          title: titleOf(summary),
          source: "local",
          projectKey: catalogSnapshot?.currentProjectKey ?? "current",
          projectLabel: list?.project ?? t("menuCurrentProject"),
          projectActiveWorkspaceId: list?.workspaceId ?? null,
          isCurrentProject: true,
          isCurrentStorage: true,
          workspaceId: list?.workspaceId ?? null,
          storageKey: list?.workspaceId ? null : (list?.storageKey ?? null),
          directory: null,
          workspaceName: null,
          repositoryId: list?.repositoryId ?? null,
          remoteCommit: null,
          remoteContentDigest: null,
          pinned: false,
          archived: false,
          artboards: summary.artboards,
          openComments: summary.openComments,
          error: summary.error,
        };
        void handleOpenCatalogEntry(localEntry);
        return;
      }
      void selectDesign(summary.slug);
    });
    const actions = el("span", "dc-menu-actions");
    const more = button(t("moreActions"), "more", () => openRowMenu(summary, more), "dc-btn dc-icon dc-act dc-more");
    more.setAttribute("aria-haspopup", "menu");
    more.setAttribute("aria-expanded", String(rowMenu?.slug === summary.slug));
    if (rowMenu?.slug === summary.slug) rowMenu.anchor = more;
    actions.append(more);
    item.append(pick, actions);
    return item;
  }

  function openRowMenu(summary: DesignSummary, anchor: HTMLElement): void {
    if (rowMenu?.slug === summary.slug) {
      closeRowMenu();
      return;
    }
    closeRowMenu();
    const node = el("div", "dc-menu dc-row-menu");
    node.setAttribute("role", "menu");
    node.dataset.testid = "design-canvas-row-menu";
    node.addEventListener("pointerdown", (event) => event.stopPropagation());
    node.addEventListener("keydown", rowMenuKey);
    const entry = (label: string, iconName: IconName, onPick: () => void, danger = false) => {
      const pick = el("button", "dc-menu-pick");
      pick.type = "button";
      pick.setAttribute("role", "menuitem");
      const mark = el("span", "dc-menu-icon");
      mark.innerHTML = icon(iconName);
      pick.append(mark, el("span", "dc-menu-title", label));
      pick.addEventListener("click", (event) => {
        event.stopPropagation();
        closeRowMenu();
        onPick();
      });
      const row = el("div", danger ? "dc-menu-item dc-menu-danger" : "dc-menu-item");
      row.append(pick);
      return row;
    };
    const ro = isReadOnly();
    if (!ro) node.append(entry(t("renameDesign"), "edit", () => startRename(summary.slug)));
    node.append(entry(t("exportDesign"), "download", () => void exportFromMenu(summary)));
    if (api.exportAllPngs) {
      node.append(entry(t("exportAllPngs"), "camera", () => void exportAllPngsFromMenu(summary)));
    }
    if (!ro && api.syncDesigns) {
      node.append(entry(t("syncWithGithub"), "refresh", () => void triggerSync(summary.slug)));
    }
    if (!ro && api.publishPrDecisionCard) {
      node.append(entry(t("publishToPr"), "gitPr", () => void publishPrFromMenu(summary)));
    }
    if (!ro) {
      node.append(
        el("div", "dc-menu-sep"),
        entry(
          t("deleteConfirm"),
          "trash",
          () => {
            menuAsking = summary.slug;
            renderMenu();
          },
          true,
        ),
      );
    }
    root.append(node);
    rowMenu = { slug: summary.slug, node, anchor };
    const box = root.getBoundingClientRect();
    const at = anchor.getBoundingClientRect();
    const beside = (menu?.getBoundingClientRect().right ?? at.right) - box.left + 4;
    const width = node.offsetWidth;
    node.style.left = `${beside + width <= box.width ? beside : Math.max(4, at.right - box.left - width)}px`;
    node.style.top = `${Math.min(at.top - box.top - 4, Math.max(4, box.height - node.offsetHeight - 4))}px`;
    const row = anchor.closest(".dc-menu-item");
    row?.classList.add("dc-open");
    anchor.setAttribute("aria-expanded", "true");
    node.querySelector<HTMLElement>(".dc-menu-pick")?.focus();
  }

  function closeRowMenu(): void {
    if (!rowMenu) return;
    rowMenu.node.remove();
    rowMenu.anchor.closest(".dc-menu-item")?.classList.remove("dc-open");
    rowMenu.anchor.setAttribute("aria-expanded", "false");
    rowMenu = null;
  }

  function rowMenuKey(event: KeyboardEvent): void {
    if (!rowMenu) return;
    event.stopPropagation();
    const items = [...rowMenu.node.querySelectorAll<HTMLElement>(".dc-menu-pick")];
    const at = items.indexOf(doc.activeElement as HTMLElement);
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      items[(at + (event.key === "ArrowDown" ? 1 : items.length - 1)) % items.length]?.focus();
    } else if (event.key === "Escape" || event.key === "ArrowLeft") {
      event.preventDefault();
      const anchor = rowMenu.anchor;
      closeRowMenu();
      anchor.focus();
    }
  }

  async function exportFromMenu(summary: DesignSummary): Promise<void> {
    if (!win) return;
    try {
      const { fileName, base64 } = await api.exportDesign(summary.slug);
      downloadBase64File(win, doc, root, fileName, base64, "application/zip");
      toast(t("designExported", { file: fileName }));
    } catch (error) {
      fail(error);
    }
  }

  function startRename(target: string): void {
    if (isReadOnly()) return;
    menuAsking = null;
    menuRenaming = target;
    renderMenu();
  }

  async function handleOpenCatalogEntry(entry: CatalogDesignEntry): Promise<void> {
    if (!api.openCatalogDesign || openingCatalogCardId) return;
    if (entry.isCurrentStorage && entry.slug === slug) return;
    openingCatalogCardId = entry.cardId;
    if (entry.source === "remote") {
      toast(t("homePullingDesign"));
    }
    try {
      await api.openCatalogDesign(entry);
    } catch (error) {
      fail(error);
    } finally {
      openingCatalogCardId = null;
    }
  }

  function catalogMenuRow(entry: CatalogDesignEntry): HTMLElement {
    const localSummary = entry.isCurrentStorage
      ? (list?.designs ?? []).find((d) => d.slug === entry.slug)
      : undefined;
    if (localSummary) {
      return menuRow(localSummary, entry);
    }
    const item = el("div", "dc-menu-item");
    item.dataset.design = entry.slug;
    item.dataset.cardId = entry.cardId;
    const mark = el("span", "dc-menu-icon");
    if (!entry.isCurrentProject) {
      mark.innerHTML = icon("arrowUpRight");
    }
    const pick = el("button", "dc-menu-pick");
    pick.type = "button";
    pick.setAttribute("role", "menuitem");
    pick.title = entry.isCurrentProject ? entry.title : `${entry.projectLabel} · ${t("menuJumpProject")}`;
    pick.append(mark, el("span", "dc-menu-title", entry.error ? `${entry.slug} ⚠` : entry.title));
    if (entry.source === "remote") {
      pick.append(el("span", "dc-menu-pill dc-pill-remote", t("homeRemoteBadge")));
    } else if (entry.isCurrentProject && entry.workspaceName) {
      pick.append(el("span", "dc-menu-pill", entry.workspaceName));
    }
    pick.addEventListener("click", () => {
      closeMenu();
      void handleOpenCatalogEntry(entry);
    });
    item.append(pick);
    return item;
  }

  function renderMenu(): void {
    if (!menu) return;
    const activeSearch = doc.activeElement instanceof win!.HTMLInputElement && doc.activeElement.classList.contains("dc-menu-search");
    const selStart = activeSearch ? (doc.activeElement as HTMLInputElement).selectionStart : null;
    const selEnd = activeSearch ? (doc.activeElement as HTMLInputElement).selectionEnd : null;
    menu.innerHTML = "";

    const catalog = catalogSnapshot;
    const totalCatalogCount = catalog ? catalog.groups.reduce((sum, g) => sum + g.designs.length, 0) : 0;
    const q = menuQuery.trim().toLowerCase();

    if (catalog && totalCatalogCount > 8) {
      const searchWrap = el("div", "dc-menu-search-wrap");
      const searchInput = el("input", "dc-menu-search");
      searchInput.type = "search";
      searchInput.placeholder = t("menuSearchPlaceholder");
      searchInput.value = menuQuery;
      searchInput.dataset.testid = "design-canvas-menu-search";
      searchInput.addEventListener("input", () => {
        menuQuery = searchInput.value;
        renderMenu();
      });
      searchInput.addEventListener("keydown", (event) => {
        if (event.key === "Escape") {
          event.stopPropagation();
          if (menuQuery) {
            menuQuery = "";
            renderMenu();
          } else {
            closeMenu();
            picker.focus();
          }
        }
      });
      searchWrap.append(searchInput);
      menu.append(searchWrap);
      if (activeSearch) {
        searchInput.focus();
        if (selStart !== null && selEnd !== null) {
          try {
            searchInput.setSelectionRange(selStart, selEnd);
          } catch {
            // Ignore selection range errors on search input.
          }
        }
      }
    }

    if (catalog && catalog.groups.length > 0) {
      let renderedAny = false;
      const currentGroups = catalog.groups.filter((g) => g.isCurrentProject);
      const otherGroups = catalog.groups.filter((g) => !g.isCurrentProject);

      const renderGroup = (group: CatalogProjectGroup, showHeading: boolean) => {
        const filtered = q
          ? group.designs.filter(
              (d) =>
                d.title.toLowerCase().includes(q) ||
                d.slug.toLowerCase().includes(q) ||
                group.label.toLowerCase().includes(q),
            )
          : group.designs;
        if (filtered.length === 0) return false;
        if (showHeading) {
          const head = el("div", "dc-menu-group");
          head.append(el("span", "", group.label));
          menu!.append(head);
        }
        for (const entry of filtered) menu!.append(catalogMenuRow(entry));
        return true;
      };

      let hadCurrent = false;
      for (const g of currentGroups) {
        if (renderGroup(g, true)) {
          hadCurrent = true;
          renderedAny = true;
        }
      }
      let addedOtherSep = false;
      for (const g of otherGroups) {
        const matches = q
          ? g.designs.filter(
              (d) =>
                d.title.toLowerCase().includes(q) ||
                d.slug.toLowerCase().includes(q) ||
                g.label.toLowerCase().includes(q),
            )
          : g.designs;
        if (matches.length === 0) continue;
        if (hadCurrent && !addedOtherSep) {
          menu.append(el("div", "dc-menu-sep"));
          addedOtherSep = true;
        }
        if (renderGroup(g, true)) renderedAny = true;
      }
      if (!renderedAny) {
        menu.append(el("div", "dc-menu-empty", t("menuNoMatches")));
      }
    } else {
      for (const summary of list?.designs ?? []) menu.append(menuRow(summary));
    }

    if (isReadOnly()) return;
    menu.append(el("div", "dc-menu-sep"));
    const load = el("button", "dc-menu-pick dc-menu-new");
    load.type = "button";
    load.setAttribute("role", "menuitem");
    load.dataset.testid = "design-canvas-import";
    const arrow = el("span", "dc-menu-icon");
    arrow.innerHTML = icon("upload");
    load.append(arrow, el("span", "dc-menu-title", t("importDesign")));
    load.addEventListener("click", () => {
      closeMenu();
      void importFromFile();
    });
    const row = el("div", "dc-menu-item");
    row.append(load);
    menu.append(row);
    if (api.syncDesigns) {
      const syncBtn = el("button", "dc-menu-pick dc-menu-new");
      syncBtn.type = "button";
      syncBtn.setAttribute("role", "menuitem");
      syncBtn.dataset.testid = "design-canvas-sync-all";
      const sIcon = el("span", "dc-menu-icon");
      sIcon.innerHTML = icon("refresh");
      syncBtn.append(sIcon, el("span", "dc-menu-title", t("syncWithGithub")));
      syncBtn.addEventListener("click", () => {
        closeMenu();
        void triggerSync();
      });
      const syncRow = el("div", "dc-menu-item");
      syncRow.append(syncBtn);
      menu.append(syncRow);
    }
  }

  let importing = false;
  async function importFromFile(): Promise<void> {
    if (importing || isReadOnly()) return;
    const file = await api.pickZip();
    if (!file) return;
    importing = true;
    try {
      const { slug: imported, title, kept } = await api.importDesign(await fileToBase64(file));
      toast(kept.length ? t("designImportedKept", { title, files: kept.join(", ") }) : t("designImported", { title }));
      await loadList();
      hideEmpty();
      if (options.pinnedSlug && options.pinnedSlug !== imported && api.openCatalogDesign) {
        await handleOpenCatalogEntry({
          cardId: `local:imported:${imported}`,
          slug: imported,
          designId: null,
          title,
          source: "local",
          projectKey: catalogSnapshot?.currentProjectKey ?? "current",
          projectLabel: list?.project ?? t("menuCurrentProject"),
          projectActiveWorkspaceId: list?.workspaceId ?? null,
          isCurrentProject: true,
          isCurrentStorage: true,
          workspaceId: list?.workspaceId ?? null,
          storageKey: list?.workspaceId ? null : (list?.storageKey ?? null),
          directory: null,
          workspaceName: null,
          repositoryId: list?.repositoryId ?? null,
          remoteCommit: null,
          remoteContentDigest: null,
          pinned: false,
          archived: false,
          artboards: 1,
          openComments: 0,
          error: null,
        });
      } else {
        await selectDesign(imported);
      }
    } catch (error) {
      fail(error);
    } finally {
      importing = false;
    }
  }

  async function renameFromMenu(summary: DesignSummary, title: string): Promise<void> {
    try {
      await api.renameDesign(summary.slug, title);
      if (list) list = { ...list, designs: list.designs.map((d) => (d.slug === summary.slug ? { ...d, title } : d)) };
      renderPicker();
      await loadList();
    } catch (error) {
      fail(error);
      renderMenu();
    }
  }

  async function deleteFromMenu(summary: DesignSummary, confirm: HTMLButtonElement): Promise<void> {
    if (confirm.disabled) return;
    confirm.disabled = true;
    deletingSlugs.add(summary.slug);
    const suspended = suspendPendingEditsFor(summary.slug);
    try {
      const inFlight = writesBySlug.get(summary.slug);
      if (inFlight) await inFlight;
      const where = await api.deleteDesign(summary.slug);
      bumpSlugGeneration(summary.slug);
      deletingSlugs.delete(summary.slug);
      menuAsking = null;
      toast(t("designDeleted", { title: titleOf(summary), path: where }));
      if (slug === summary.slug) await selectDesign(null, { flush: false });
      await loadList();
      renderMenu();
    } catch (error) {
      deletingSlugs.delete(summary.slug);
      restorePendingEdits(suspended);
      confirm.disabled = false;
      fail(error);
    }
  }

  function menuKey(event: KeyboardEvent): void {
    if (!menu) return;
    event.stopPropagation();
    if (event.target instanceof win!.HTMLInputElement) return;
    const items = [...menu.querySelectorAll<HTMLElement>(".dc-menu-pick")];
    const at = items.indexOf(doc.activeElement as HTMLElement);
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      items[(at + (event.key === "ArrowDown" ? 1 : items.length - 1)) % items.length]?.focus();
    } else if (event.key === "F2" && at >= 0 && !isReadOnly()) {
      const rowEl = items[at]!.closest<HTMLElement>(".dc-menu-item");
      const targetDesign = rowEl?.dataset.currentStorage === "true" ? rowEl.dataset.design : undefined;
      if (targetDesign) {
        event.preventDefault();
        startRename(targetDesign);
      }
    } else if (event.key === "Escape") {
      event.preventDefault();
      if (rowMenu) closeRowMenu();
      else if (menuAsking) {
        menuAsking = null;
        renderMenu();
      } else {
        closeMenu();
        picker.focus();
      }
    }
  }

  function showEmpty(): void {
    if (empty) return;
    empty = el("div", "dc-empty");
    const card = el("div", "dc-card");
    card.dataset.testid = "design-canvas-empty";
    card.append(el("h2", "", t("emptyTitle")), el("p", "", t("emptyGuide")));
    if (!isReadOnly()) {
      const row = el("div", "dc-row");
      if (api.syncDesigns) {
        row.append(button(t("syncWithGithub"), "refresh", () => void triggerSync()));
      }
      row.append(button(t("importDesign"), "upload", () => void importFromFile()));
      card.append(row);
    }
    empty.append(card);
    viewport.append(empty);
  }

  function hideEmpty(): void {
    empty?.remove();
    empty = null;
  }

  function closeModal(): void {
    modal?.remove();
    modal = null;
  }

  async function selectDesign(next: string | null, opts?: { flush?: boolean }): Promise<void> {
    if (next === slug && design) return;
    const previousSlug = slug;
    if (previousSlug && opts?.flush !== false) flushPendingEditsFor(previousSlug);
    selectionEpoch++;
    loadEpoch++;
    undoStack.length = 0;
    redoStack.length = 0;
    slug = next;
    options.onSlugChange(next);
    design = null;
    comments = [];
    selection = null;
    tweakValues = {};
    sentVars.clear();
    tweaksRendered = "";
    tweakShown = null;
    tweakHoverNames = [];
    clearBoards();
    userMoved = false;
    living.setSlug(next);
    living.setSyncItem(next ? (syncStateSnapshot?.bySlug.get(next) ?? null) : null);
    renderTargetSelects();
    renderPicker();
    renderSide();
    renderTweaks(true);
    renderTree();
    renderProps();
    renderSyncUi();
    if (!next) return;
    await loadDesign();
  }

  async function loadDesign(): Promise<void> {
    if (!slug) return;
    const wanted = slug;
    const mySelectEpoch = selectionEpoch;
    const myLoadEpoch = ++loadEpoch;
    while (true) {
      const pendingWrite = writesBySlug.get(wanted);
      if (!pendingWrite) break;
      await pendingWrite;
      if (destroyed || slug !== wanted || selectionEpoch !== mySelectEpoch || loadEpoch !== myLoadEpoch) return;
    }
    const writeGenBeforeGet = writeGenBySlug.get(wanted) ?? 0;
    try {
      const next = await api.getDesign(wanted);
      if (destroyed || slug !== wanted || selectionEpoch !== mySelectEpoch || loadEpoch !== myLoadEpoch) return;
      if ((writeGenBySlug.get(wanted) ?? 0) !== writeGenBeforeGet) {
        void loadDesign();
        return;
      }
      const changedVersion = design !== null && design.version !== next.version;
      design = next;
      comments = next.comments;
      if (changedVersion) living.recheck();
      if (pendingTweakSave?.slug !== wanted && !tweaksInFlightBySlug.has(wanted)) {
        tweakValues = next.tweakValues;
      }
      syncReadOnlyUi();
      renderPicker();
      showBanner(next.error);
      if (next.manifest) {
        syncBoards(next);
        const restoredDraft = draftBySlug.get(wanted);
        if (restoredDraft && !popover && !isReadOnly() && boards.has(restoredDraft.boardId)) {
          openPopover({
            kind: "new",
            boardId: restoredDraft.boardId,
            picked: restoredDraft.picked,
            viewport: restoredDraft.picked.rect,
          });
        }
      } else clearBoards();
      refreshComments();
      renderTweaks();
      sendTweaks();
      sendTweakScan();
    } catch (error) {
      if (!destroyed && slug === wanted && selectionEpoch === mySelectEpoch && loadEpoch === myLoadEpoch) {
        showBanner(describe(error));
      }
    }
  }

  async function loadList(): Promise<void> {
    const next = await api.listDesigns();
    if (destroyed) return;
    const changed = list?.version !== next.version;
    list = next;
    syncReadOnlyUi();
    if (changed) renderPicker();
    const slugs = next.designs.map((summary) => summary.slug);
    if (options.pinnedSlug) {
      if (!slugs.includes(options.pinnedSlug)) {
        clearBoards();
        showBanner(t("designUnavailable"));
        renderPicker();
        return;
      }
      hideEmpty();
      if (slug !== options.pinnedSlug) {
        await selectDesign(options.pinnedSlug, { flush: false });
      } else if (changed || !design) {
        await loadDesign();
      }
      if (changed) void refreshSyncStatus(false);
      return;
    }
    if (slugs.length === 0) {
      showEmpty();
      if (slug) {
        bumpSlugGeneration(slug);
        discardPendingEditsFor(slug);
        await selectDesign(null, { flush: false });
      }
      return;
    }
    hideEmpty();
    const known = expectingNew;
    const added = known ? slugs.find((candidate) => !known.has(candidate)) : undefined;
    if (added) {
      expectingNew = null;
      await selectDesign(added);
    } else if (!slug || !slugs.includes(slug)) {
      const vanished = Boolean(slug && !slugs.includes(slug));
      if (vanished && slug) {
        bumpSlugGeneration(slug);
        discardPendingEditsFor(slug);
      }
      await selectDesign(slugs[0] ?? null, { flush: !vanished });
    } else if (changed) {
      await loadDesign();
    }
    if (changed) void refreshSyncStatus(false);
  }

  // ---- Polling -----------------------------------------------------------------------------

  let ticking = false;
  let tickCount = 0;
  async function tick(): Promise<void> {
    if (ticking || destroyed || doc.hidden) return;
    ticking = true;
    try {
      if (tickCount++ % 3 === 0) await loadList();
      if (slug && design && !popoverEditing() && ![...boards.values()].some((board) => board.editing)) {
        const wanted = slug;
        const myEpoch = selectionEpoch;
        const version = await api.getDesignVersion(wanted);
        if (!destroyed && slug === wanted && selectionEpoch === myEpoch && design && version !== design.version) {
          await loadDesign();
        }
      }
    } catch {
      // A failed poll is retried on the next tick.
    } finally {
      ticking = false;
    }
  }

  function popoverEditing(): boolean {
    return popover?.state.kind === "new" || (popover?.state.kind === "existing" && popover.state.editing);
  }

  // ---- Events ------------------------------------------------------------------------------

  function boardFor(source: unknown): Board | null {
    for (const board of boards.values()) if (board.frame && board.frame.contentWindow === source) return board;
    return null;
  }

  function onMessage(event: MessageEvent): void {
    const board = boardFor(event.source);
    if (!board) return;
    const parsed = fromRuntimeSchema.safeParse(event.data);
    if (!parsed.success) return;
    handle(board, parsed.data);
  }

  function handle(board: Board, message: FromRuntime): void {
    switch (message.type) {
      case "ready":
        board.ready = true;
        post(board, { type: "mode", mode });
        post(board, { type: "guides", on: guides });
        post(board, { type: "zoom", zoom: view.zoom });
        sendTweaks(board);
        sendTweakScan(board);
        sendLayers(board);
        if (tweakShown) post(board, { type: "tweak-show", name: tweakShown });
        sendPins();
        resize(board, message.height);
        break;
      case "size":
        resize(board, message.height);
        break;
      case "pick":
        if (mode === "comment" && !isReadOnly()) {
          openPopover({ kind: "new", boardId: board.view.id, picked: message.picked, viewport: message.viewport });
        }
        break;
      case "pin":
        openPopover({ kind: "existing", id: message.id, boardId: board.view.id, viewport: message.viewport, editing: false });
        break;
      case "pin-location": {
        if (!pendingReveal || pendingReveal.id !== message.id || pendingReveal.boardId !== board.view.id) break;
        clearTimeout(pendingReveal.timer);
        pendingReveal = null;
        const matched = comments.find((candidate) => candidate.id === message.id);
        if (matched) completeReveal(matched, board, message.rect, message.viewport);
        break;
      }
      case "wheel": {
        const screen = toScreen(board.view.id, { x: message.x, y: message.y, width: 0, height: 0 });
        if (screen) wheel(message.deltaX, message.deltaY, message.zoom, screen.x, screen.y);
        break;
      }
      case "pan":
        if (message.phase === "start") panFrom(board, message.x, message.y);
        else if (drag?.pointer === null) stopDrag();
        break;
      case "key":
        handleKey(message.key, message.meta, message.shift);
        break;
      case "moved":
        if (mode === "move" && !isReadOnly()) queueMove(board, message.dcId, message.before, message.after);
        break;
      case "text-edited":
        if (mode === "move" && !isReadOnly()) void textEdited(board, message.target, message.before, message.after);
        break;
      case "editing":
        board.editing = message.on;
        break;
      case "tweak-uses":
        board.tweakCounts = message.counts;
        renderUses();
        refreshBadges();
        break;
      case "tweak-hover":
        tweakHoverNames = message.names;
        renderUses();
        break;
      case "uneditable": {
        const now = Date.now();
        if (now - unmovableToastAt > 3000) toast(t(message.reason === "svg" ? "notEditableSvg" : "notEditable"));
        unmovableToastAt = now;
        break;
      }
      case "layers":
        board.layers = message.nodes;
        renderTree();
        break;
      case "selection":
        onSelection(board, message.node);
        break;
      case "unmovable": {
        const now = Date.now();
        if (now - unmovableToastAt > 3000) toast(t(message.reason === "unit" ? "notMovableUnit" : "notMovable"));
        unmovableToastAt = now;
        break;
      }
      case "navigate": {
        const target = design?.artboards.find((artboard) => artboard.file === message.file);
        if (target) focusBoard(target.id);
        else toast(t("noSuchPage", { file: message.file }));
        break;
      }
    }
  }

  function resize(board: Board, height: number): void {
    if (board.view.height) return;
    const next = Math.min(MAX_PAGE_HEIGHT, Math.max(120, Math.ceil(height)));
    if (Math.abs(next - board.height) < 1) return;
    board.height = next;
    queueLayout();
  }

  win.addEventListener("message", onMessage);

  const onPaste = (event: ClipboardEvent) => {
    if (isReadOnly() || !api.uploadAsset) return;
    if (typing(event.target)) return;
    if ([...boards.values()].some((board) => board.editing)) return;
    const file = extractClipboardImage(event);
    if (!file) return;
    const board = targetBoardForPasteOrPick();
    if (!board) return;
    event.preventDefault();
    void uploadImageToBoard(board, file);
  };
  root.addEventListener("paste", onPaste);

  viewport.addEventListener(
    "wheel",
    (event) => {
      event.preventDefault();
      const rect = viewport.getBoundingClientRect();
      wheel(event.deltaX, event.deltaY, event.ctrlKey || event.metaKey, event.clientX - rect.left, event.clientY - rect.top);
    },
    { passive: false },
  );

  let drag: { x: number; y: number; view: View; pointer: number | null } | null = null;
  function startDrag(x: number, y: number, pointer: number | null): void {
    drag = { x, y, view, pointer };
    viewport.classList.add("dc-grabbing");
    world.classList.add("dc-panning");
    root.focus({ preventScroll: true });
  }
  function dragTo(x: number, y: number): void {
    if (drag) setView({ ...drag.view, x: drag.view.x + x - drag.x, y: drag.view.y + y - drag.y }, true);
  }
  function stopDrag(): void {
    drag = null;
    viewport.classList.remove("dc-grabbing");
    if (!spaceHeld && mode !== "hand") world.classList.remove("dc-panning");
  }
  function panFrom(board: Board, x: number, y: number): void {
    if (drag) return;
    const screen = toScreen(board.view.id, { x, y, width: 0, height: 0 });
    if (!screen) return;
    const rect = viewport.getBoundingClientRect();
    startDrag(rect.left + screen.x, rect.top + screen.y, null);
  }
  viewport.addEventListener("pointerdown", (event) => {
    const onBackground = event.target === viewport || event.target === world;
    if (!(onBackground || spaceHeld || mode === "hand" || event.button === 1)) return;
    if (event.button !== 0 && event.button !== 1) return;
    if (popover && onBackground && !spaceHeld && mode !== "hand") closePopover();
    startDrag(event.clientX, event.clientY, event.pointerId);
    viewport.setPointerCapture(event.pointerId);
    event.preventDefault();
  });
  const followPan = (event: PointerEvent) => {
    if (drag?.pointer !== null || event.pointerType !== "mouse") return;
    if (event.buttons & 4) dragTo(event.clientX, event.clientY);
    else stopDrag();
  };
  const endPan = (event: PointerEvent) => {
    if (drag?.pointer !== null || event.button !== 1) return;
    dragTo(event.clientX, event.clientY);
    stopDrag();
  };
  win.addEventListener("pointermove", followPan);
  win.addEventListener("pointerup", endPan);
  let hoverClearedAt = 0;
  root.addEventListener("pointermove", () => {
    if (mode !== "comment" && mode !== "move") return;
    const now = Date.now();
    if (now - hoverClearedAt < 200) return;
    hoverClearedAt = now;
    broadcast({ type: "clear-hover" });
  });
  viewport.addEventListener("pointermove", (event) => {
    if (!drag || event.pointerId !== drag.pointer) return;
    dragTo(event.clientX, event.clientY);
  });
  const endDrag = (event: PointerEvent) => {
    if (!drag || event.pointerId !== drag.pointer) return;
    stopDrag();
  };
  viewport.addEventListener("pointerup", endDrag);
  viewport.addEventListener("pointercancel", endDrag);

  function typing(target: EventTarget | null): boolean {
    return target instanceof win!.HTMLElement && !!target.closest("textarea, input, select, [contenteditable]");
  }

  root.addEventListener("keydown", (event) => {
    if (typing(event.target)) return;
    if (event.key === " " && !event.repeat) {
      spaceHeld = true;
      viewport.classList.add("dc-grab");
      world.classList.add("dc-panning");
      event.preventDefault();
      return;
    }
    if (handleKey(event.key, event.metaKey || event.ctrlKey, event.shiftKey)) event.preventDefault();
  });
  root.addEventListener("keyup", (event) => {
    if (event.key !== " ") return;
    spaceHeld = false;
    if (mode === "hand") return;
    viewport.classList.remove("dc-grab");
    if (!drag) world.classList.remove("dc-panning");
  });

  const closeMenuOutside = (event: PointerEvent) => {
    const target = event.target as Node;
    if (openModelMenu && !openModelMenu.contains(target) && !commentTarget.modelBtn.contains(target) && !tweakTarget.modelBtn.contains(target)) {
      closeModelMenus();
    }
    if (rowMenu && !rowMenu.node.contains(target) && !rowMenu.anchor.contains(target)) closeRowMenu();
    if (rowMenu?.node.contains(target)) return;
    if (menu && !menu.contains(target) && !picker.contains(target)) closeMenu();
  };
  doc.addEventListener("pointerdown", closeMenuOutside, true);
  win.addEventListener("blur", closeMenu);
  const endTweakDrag = (event: PointerEvent) => {
    if (!tweakDragging) return;
    tweakDragging = false;
    const row = (doc.elementFromPoint(event.clientX, event.clientY) as HTMLElement | null)?.closest?.(".dc-tweak");
    const over = [...tweakRows.values()].find((entry) => entry.row === row);
    showTweak(over ? over.tweak.var : null);
  };
  win.addEventListener("pointerup", endTweakDrag);
  resolvedBox.addEventListener("change", () => {
    showResolved = resolvedBox.checked;
    refreshComments();
  });

  const syncNarrowDrawer = () => {
    const width = root.clientWidth || host.clientWidth;
    root.classList.toggle("dc-narrow", width > 0 && width < 720);
  };
  const resizeObserver = new win.ResizeObserver(() => {
    syncNarrowDrawer();
    if (!userMoved) fit();
    else positionPopover();
  });
  resizeObserver.observe(root);
  resizeObserver.observe(viewport);

  living.setSlug(slug);
  const stopLiving = living.subscribe(onLivingState);
  const recheckLiving = () => {
    if (!doc.hidden) living.recheck(LIVING_FOCUS_RECHECK_MS);
  };
  win.addEventListener("focus", recheckLiving);
  doc.addEventListener("visibilitychange", recheckLiving);
  setMode("move");
  syncNarrowDrawer();
  if (!doc.activeElement || doc.activeElement === doc.body) root.focus({ preventScroll: true });
  setSide(host.clientWidth >= 900 ? "comments" : null);
  syncReadOnlyUi();
  renderSide();
  applyView();
  void tick();
  void refreshSyncStatus(false);
  if (api.checkLivingDesigns && !isReadOnly()) {
    void api
      .checkLivingDesigns({ fetchOrigin: false })
      .then(() => refreshSyncStatus(false))
      .catch(() => {});
  }
  const timer = setInterval(() => void tick(), options.pollMs ?? 1500);

  function renderStatus(): void {
    status.innerHTML = "";
    const target = currentTarget().agent;
    const busy =
      target?.status === "running" ||
      target?.status === "initializing" ||
      (!target && (agentStatus === "running" || agentStatus === "initializing"));
    if (busy) {
      status.append(el("span", "dc-dot"), doc.createTextNode(t("agentWorking")));
    }
  }

  return {
    setTheme(colors) {
      applyTheme(root, colors);
    },
    setAgentStatus(next) {
      agentStatus = next;
      renderStatus();
      renderSide();
    },
    setAgents(agents, nextActiveLeft) {
      liveAgents = [...agents];
      activeLeftAgentId = nextActiveLeft;
      renderTargetSelects();
      renderStatus();
      renderSide();
    },
    setLaunchModels(models) {
      launchModels = models;
      renderTargetSelects();
    },
    setSiblingWorkspaceNotice(notice) {
      renderSiblingBar(notice);
    },
    select(next) {
      expectingNew = null;
      void selectDesign(next);
    },
    expectNew(known) {
      expectingNew = new Set(known);
      void loadList().catch(() => {});
    },
    destroy() {
      destroyed = true;
      for (const key of [...pendingMoves.keys()]) void flush(key);
      void flushPendingTweakSave();
      clearInterval(timer);
      if (toastTimer) clearTimeout(toastTimer);
      if (pendingReveal) clearTimeout(pendingReveal.timer);
      stopLiving();
      living.destroy();
      win.removeEventListener("focus", recheckLiving);
      doc.removeEventListener("visibilitychange", recheckLiving);
      resizeObserver.disconnect();
      win.removeEventListener("message", onMessage);
      root.removeEventListener("paste", onPaste);
      doc.removeEventListener("pointerdown", closeMenuOutside, true);
      win.removeEventListener("blur", closeMenu);
      win.removeEventListener("pointerup", endTweakDrag);
      win.removeEventListener("pointermove", followPan);
      win.removeEventListener("pointerup", endPan);
      root.remove();
    },
  };
}
