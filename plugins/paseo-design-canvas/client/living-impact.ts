import {
  type LivingArtboardKind,
  type LivingRuntimeStatus,
  type LivingSummaryArtboard,
  type Manifest,
  safeWatchPathSchema,
} from "../shared/design";
import { buildStableMessageId } from "../shared/prompts";
import type { DesignSyncItem, LivingArtboardImpact, LivingBaselineSnapshot, LivingImpactReport } from "../shared/rpc";

export type Translate = (key: string, values?: Record<string, string>) => string;

/** The Living Design calls a canvas binds to its workspace. A read-only canvas leaves them undefined. */
export interface LivingApi {
  getLivingImpact?(slug: string, options?: { fetchOrigin?: boolean }): Promise<LivingImpactReport>;
  summarizeLivingImpact?(
    slug: string,
    options?: { force?: boolean } & Partial<LivingConfirmAnchors>,
  ): Promise<{ slug: string; status: "cached" | "running" | "failed"; runId: string | null; error: string | null }>;
  startLivingRefresh?(
    slug: string,
    artboardIds: string[],
    options?: Partial<LivingConfirmAnchors>,
  ): Promise<{ slug: string; status: LivingRuntimeStatus; runId: string | null; error: string | null }>;
  markLivingAligned?(
    slug: string,
    options?: { artboardIds?: string[]; targetCommit?: string },
  ): Promise<{
    slug: string;
    alignedArtboardIds: string[];
    targetCommit: string;
    allAligned: boolean;
    undoSnapshot?: LivingBaselineSnapshot;
  }>;
  restoreLivingBaselines?(
    slug: string,
    snapshot: LivingBaselineSnapshot,
  ): Promise<{ slug: string; restored: boolean }>;
  suggestLivingScopes?(slug: string): Promise<{
    slug: string;
    sharedWatchPaths: string[];
    artboards: Record<string, { watchPaths: string[]; kind: "html" | "screenshot"; kindReason: string }>;
  }>;
  updateLivingScopes?(
    slug: string,
    scopes: {
      sharedWatchPaths?: string[];
      artboards: Record<string, { watchPaths?: string[]; kind?: LivingArtboardKind }>;
    },
  ): Promise<{ slug: string; livingConfigHash: string; scopingMode: "artboard" | "coarse" }>;
  applyLivingCandidate?(
    slug: string,
    action: "apply" | "discard",
    expectedRunId?: string | null,
  ): Promise<{ slug: string; status: string; appliedCommit: string | null; error?: string | null }>;
}

/** What the user saw when agreeing to run a model on a pulled design; the host rejects the run if any of it moved. */
export interface LivingConfirmAnchors {
  authorizeLocal: true;
  expectedDesignId: string | null;
  expectedLivingConfigHash: string;
  expectedTargetCommit: string;
  expectedLiveDigest: string;
}

export type LivingModelAction = "summary" | "refresh";
export type LivingBusy =
  | "summary"
  | "refresh"
  | "align"
  | "handoff"
  | "suggest"
  | "scopes"
  | "candidate"
  | null;

export interface LivingScopeDraft {
  shared: string;
  boards: Record<string, string>;
}

export interface LivingImpactState {
  slug: string | null;
  open: boolean;
  focusId: string | null;
  /** Counts focus requests, so asking for the same artboard twice scrolls to it twice. */
  focusSeq: number;
  report: LivingImpactReport | null;
  syncItem: DesignSyncItem | null;
  loading: boolean;
  fetching: boolean;
  fetchFailed: boolean;
  error: string | null;
  confirm: { action: LivingModelAction; anchors: LivingConfirmAnchors | null; force: boolean } | null;
  busy: LivingBusy;
  deselected: ReadonlySet<string>;
  /** Screenshot artboards already handed to a chat for the target commit on screen. */
  handedOff: Readonly<Record<string, string>>;
  scopeDraft: LivingScopeDraft | null;
  scopeError: { kind: "invalid_path"; path: string } | { kind: "no_board_paths" } | null;
}

export type LivingNotice =
  | { kind: "aligned"; count: number; undo: (() => void) | null }
  | { kind: "align_undone" }
  | { kind: "applied" }
  | { kind: "discarded" }
  | { kind: "blocked"; status: string; error: string | null }
  | { kind: "handed_off"; agentId: string; agentTitle: string; count: number }
  | { kind: "scopes_saved" }
  | { kind: "error"; error: string };

export interface LivingImpactHost {
  api(): LivingApi;
  /** Settles unsaved canvas edits so the digest the user confirms is the one on disk. */
  flushEdits(slug: string): Promise<void>;
  sendToChat(
    slug: string,
    build: (agentId: string) => { text: string; messageId: string },
  ): Promise<{ agentId: string; title: string } | null>;
  designContext(slug: string): { manifest: Manifest | null; storagePath: string | null };
  onDesignChanged(slug: string): Promise<void> | void;
  onLivingChanged(slug: string): void;
  notify(notice: LivingNotice): void;
  isVisible?(): boolean;
  pollMs?: number;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const FRESH_STATE: Omit<LivingImpactState, "slug"> = {
  open: false,
  focusId: null,
  focusSeq: 0,
  report: null,
  syncItem: null,
  loading: false,
  fetching: false,
  fetchFailed: false,
  error: null,
  confirm: null,
  busy: null,
  deselected: new Set(),
  handedOff: {},
  scopeDraft: null,
  scopeError: null,
};

// ---- Derived view data -----------------------------------------------------------------------

export interface LivingBar {
  kind: "stale" | "unknown" | "running" | "ready" | "blocked";
  count: number;
  total: number;
  status: LivingRuntimeStatus | null;
  runId: string | null;
  error: string | null;
}

/** Whether the current design has Living Design tracking enabled (even when all artboards are aligned). */
export function hasLivingTracking(state: LivingImpactState): boolean {
  if (state.report) return state.report.hasLiving;
  return Boolean(state.syncItem?.livingHasTracking || state.syncItem?.livingStatus);
}

/** The one line the canvas shows above the artboards, or null when the design matches the code. */
export function livingBar(state: LivingImpactState): LivingBar | null {
  const { report, syncItem } = state;
  if (report) {
    if (!report.hasLiving || !report.livingEnabled) return null;
    const pending = report.pendingRefresh;
    const base = {
      count: report.staleArtboardCount,
      total: report.totalArtboardCount,
      status: pending?.status ?? report.status,
      runId: pending?.runId ?? null,
      error: pending?.lastError ?? report.error,
    };
    if (pending?.status === "running") return { ...base, kind: "running", count: pending.selectedArtboardIds.length };
    if (pending?.candidateReady) {
      return {
        ...base,
        kind: pending.status === "candidate_ready" ? "ready" : "blocked",
        count: pending.selectedArtboardIds.length,
      };
    }
    if (report.staleArtboardCount > 0) return { ...base, kind: "stale" };
    const unknown = report.artboards.filter((board) => board.status === "unknown").length;
    return unknown > 0 ? { ...base, kind: "unknown", count: unknown } : null;
  }
  if (!syncItem?.livingStatus) return null;
  const selected = syncItem.livingSelectedArtboards?.length ?? 0;
  const base = {
    count: syncItem.livingStaleCount ?? syncItem.livingStaleArtboardIds?.length ?? 0,
    total: syncItem.livingTotalArtboards ?? 0,
    status: syncItem.livingStatus,
    runId: syncItem.livingRunId ?? null,
    error: syncItem.livingLastError ?? null,
  };
  if (syncItem.livingCandidateReady) {
    return { ...base, kind: syncItem.livingStatus.startsWith("blocked_") ? "blocked" : "ready", count: selected };
  }
  if (syncItem.livingStatus === "running") return { ...base, kind: "running", count: selected };
  if (base.count > 0) return { ...base, kind: "stale" };
  if (syncItem.livingStatus === "unknown") return { ...base, kind: "unknown" };
  return null;
}

export type BlockedReason = "comments" | "local" | "conflict" | "unreadable";

/** Why a staged update cannot be applied, or null when the status is not a safety block. */
export function blockedReason(status: string | null): BlockedReason | null {
  switch (status) {
    case "blocked_by_open_comments":
      return "comments";
    case "blocked_by_local_changes":
      return "local";
    case "blocked_by_conflict":
      return "conflict";
    case "blocked_by_unreadable_state":
      return "unreadable";
    default:
      return null;
  }
}

/** Artboards that carry the "code updated" mark on the canvas. */
export function staleArtboardIds(state: LivingImpactState): ReadonlySet<string> {
  const { report, syncItem } = state;
  if (report) {
    if (!report.livingEnabled) return new Set();
    return new Set(report.artboards.filter((board) => board.status === "stale").map((board) => board.artboardId));
  }
  return new Set(syncItem?.livingStaleArtboardIds ?? []);
}

export function groupArtboards(report: LivingImpactReport): {
  affected: LivingArtboardImpact[];
  fresh: LivingArtboardImpact[];
} {
  return {
    affected: [
      ...report.artboards.filter((board) => board.status === "stale"),
      ...report.artboards.filter((board) => board.status === "unknown"),
    ],
    fresh: report.artboards.filter((board) => board.status === "fresh"),
  };
}

export function isRefreshable(board: LivingArtboardImpact): boolean {
  return board.kind === "html" && board.status === "stale";
}

export function selectedForRefresh(state: LivingImpactState): string[] {
  return (state.report?.artboards ?? [])
    .filter((board) => isRefreshable(board) && !state.deselected.has(board.artboardId))
    .map((board) => board.artboardId);
}

export function screenshotsToRecapture(state: LivingImpactState): string[] {
  return (state.report?.artboards ?? [])
    .filter((board) => board.kind === "screenshot" && board.status === "stale")
    .map((board) => board.artboardId);
}

export function changedFiles(board: LivingArtboardImpact): string[] {
  return [...new Set([...board.uiChangedPaths, ...board.sharedChangedPaths])];
}

/** Marking an artboard aligned drops a staged update that covers it, so the user settles that update first. */
export function alignBlocked(state: LivingImpactState, artboardIds?: readonly string[]): boolean {
  const pending = state.report?.pendingRefresh;
  if (!pending || !(pending.status === "running" || pending.candidateReady)) return false;
  if (!artboardIds || pending.selectedArtboardIds.length === 0) return true;
  return artboardIds.some((id) => pending.selectedArtboardIds.includes(id));
}

export type RefreshBlock = "comments" | "conflict" | "pending" | "model" | null;

export function refreshBlock(state: LivingImpactState): RefreshBlock {
  const report = state.report;
  if (!report) return null;
  if (report.pendingRefresh?.status === "running" || report.pendingRefresh?.candidateReady) return "pending";
  if (report.openCommentCount > 0) return "comments";
  if (report.hasSyncConflict) return "conflict";
  if (report.resolvedModelError) return "model";
  return null;
}

export function summaryFor(report: LivingImpactReport, artboardId: string): LivingSummaryArtboard | null {
  return report.summary?.artboards[artboardId] ?? null;
}

export function shortCommit(sha: string | null | undefined): string {
  return sha ? sha.slice(0, 7) : "—";
}

/** Formats a provider/model identifier into a clean human-readable label (e.g. `claude/claude-haiku-5-5` -> `Haiku 5.5`). */
export function modelLabel(value: string | null | undefined): string {
  if (!value) return "";
  const slash = value.indexOf("/");
  const provider = slash >= 0 ? value.slice(0, slash).toLowerCase() : "";
  const model = slash >= 0 ? value.slice(slash + 1) : value;
  if (provider === "smart-router") return model.charAt(0).toUpperCase() + model.slice(1);
  if (/^claude-haiku-(\d+)-(\d+)$/i.test(model)) return model.replace(/^claude-haiku-(\d+)-(\d+)$/i, "Haiku $1.$2");
  if (/^claude-sonnet-(\d+)-(\d+)$/i.test(model)) return model.replace(/^claude-sonnet-(\d+)-(\d+)$/i, "Sonnet $1.$2");
  if (/^gemini-/i.test(model)) {
    return model
      .split("-")
      .map((part) => (/^\d/.test(part) ? part : part.charAt(0).toUpperCase() + part.slice(1)))
      .join(" ");
  }
  if (/^gpt-/i.test(model)) {
    return model
      .replace(/^gpt-/i, "GPT-")
      .replace(/-mini\b/i, " Mini")
      .replace(/-nano\b/i, " Nano");
  }
  return model;
}

export type UnknownReason = "no_baseline" | "no_target" | "missing_commit";

export function unknownReason(board: LivingArtboardImpact): UnknownReason {
  if (!board.reflectedCommit) return "no_baseline";
  if (!board.targetCommit) return "no_target";
  return "missing_commit";
}

function expectedAnchors(report: LivingImpactReport | null): Partial<LivingConfirmAnchors> | undefined {
  if (!report?.livingConfigHash || !report.targetCommit || !report.liveDigest) return undefined;
  return {
    expectedDesignId: report.designId,
    expectedLivingConfigHash: report.livingConfigHash,
    expectedTargetCommit: report.targetCommit,
    expectedLiveDigest: report.liveDigest,
  };
}

function confirmAnchors(report: LivingImpactReport): LivingConfirmAnchors | null {
  if (!report.livingConfigHash || !report.targetCommit || !report.liveDigest) return null;
  return {
    authorizeLocal: true,
    expectedDesignId: report.designId,
    expectedLivingConfigHash: report.livingConfigHash,
    expectedTargetCommit: report.targetCommit,
    expectedLiveDigest: report.liveDigest,
  };
}

/** The bar's sentence; both canvases show the same one. */
export function livingBarText(bar: LivingBar, t: Translate): string {
  const values = { count: String(bar.count), total: String(bar.total) };
  if (bar.kind !== "blocked") return t(`livingBar_${bar.kind}`, values);
  return t(`livingBlocked_${blockedReason(bar.status) ?? "unreadable"}`);
}

/** What a Design home card says about a design whose code moved on. */
export function livingStaleMeta(
  card: { livingStaleArtboardCount?: number; livingTotalArtboardCount?: number },
  t: Translate,
): string {
  const count = card.livingStaleArtboardCount ?? 0;
  const total = card.livingTotalArtboardCount ?? 0;
  return count > 0 && total > 0
    ? t("homeLivingStaleCount", { count: String(count), total: String(total) })
    : t("homeLivingStaleShort");
}

/** The toast for a finished action. */
export function livingNoticeText(notice: LivingNotice, t: Translate): string {
  switch (notice.kind) {
    case "aligned":
      return t("livingAligned", { count: String(notice.count) });
    case "handed_off":
      return t("livingHandedOff", { agent: notice.agentTitle, count: String(notice.count) });
    case "blocked": {
      const reason = blockedReason(notice.status);
      return reason ? t(`livingBlocked_${reason}`) : t("error", { error: notice.error ?? notice.status });
    }
    case "error":
      return t("error", { error: notice.error });
    default:
      return t(`livingNotice_${notice.kind}`);
  }
}

// ---- Watch scope drafts ----------------------------------------------------------------------

function parsePaths(text: string): { paths: string[]; invalid: string | null } {
  const paths: string[] = [];
  for (const raw of text.split(/[\n,]/)) {
    const line = raw.trim();
    if (!line) continue;
    const parsed = safeWatchPathSchema.safeParse(line);
    if (!parsed.success) return { paths, invalid: line };
    if (!paths.includes(parsed.data)) paths.push(parsed.data);
  }
  return { paths, invalid: null };
}

export function scopeErrorText(state: LivingImpactState, t: Translate): string | null {
  if (!state.scopeError) return null;
  return state.scopeError.kind === "invalid_path"
    ? t("livingScopeInvalid", { path: state.scopeError.path })
    : t("livingScopeNeedsBoard");
}

// ---- Chat handoff ----------------------------------------------------------------------------

const HANDOFF_FILE_LIMIT = 20;

/** The message that asks an agent to recapture screenshot artboards from the running product. */
export function recapturePrompt(input: {
  slug: string;
  manifest: Manifest | null;
  storagePath: string | null;
  report: LivingImpactReport;
  artboardIds: readonly string[];
}): string {
  const { slug, manifest, storagePath, report, artboardIds } = input;
  const boards = report.artboards.filter((board) => artboardIds.includes(board.artboardId));
  const dir = storagePath ? `${storagePath.replace(/\/+$/, "")}/${slug}/` : `design/${slug}/`;
  const target = report.targetSource === "origin" ? `origin/${report.sourceBranch ?? "main"}` : "HEAD";
  const sections = boards.map((board) => {
    const files = changedFiles(board);
    const summary = summaryFor(report, board.artboardId);
    const more = files.length - HANDOFF_FILE_LIMIT;
    return [
      `- ${board.artboardId} ("${board.title}", ${board.file})`,
      `  Commits: ${board.reflectedCommit ?? "none"}..${board.targetCommit ?? report.targetCommit ?? "none"}`,
      `  Changed files: ${files.slice(0, HANDOFF_FILE_LIMIT).join(", ")}${more > 0 ? ` (+${more} more)` : ""}`,
      ...(summary ? [`  Summary: ${[summary.headline, ...summary.bullets].join("; ")}`] : []),
    ].join("\n");
  });
  return [
    `Please recapture ${boards.length === 1 ? "this screenshot artboard" : `these ${boards.length} screenshot artboards`} of the design "${manifest?.title ?? slug}" in ${dir}. The product code behind ${boards.length === 1 ? "it" : "them"} changed on ${target} (${shortCommit(report.targetCommit)}):`,
    "",
    sections.join("\n\n"),
    "",
    `These artboards show real product captures. Run the app at ${report.targetCommit ?? target}, capture the same screens and states again, and replace the image files in ${dir}. Do not redraw a screen as HTML. Keep existing overlays and data-dc-id attributes.`,
    "",
    report.targetCommit
      ? `When a capture is in place, call design_set_living for "${slug}" with markReflectedArtboardIds listing the artboards you updated and reflectedCommit set to "${report.targetCommit}". That records the exact captured commit as their baseline without changing local Living authorization.`
      : `When a capture is in place, call design_set_living for "${slug}" with markReflectedArtboardIds listing the artboards you updated. That records your checkout's HEAD as their baseline without changing local Living authorization.`,
  ].join("\n");
}

// ---- Controller ------------------------------------------------------------------------------

/**
 * Living Design state shared by the desktop and mobile canvases. Every response is checked against
 * the design it was asked for, so switching designs never shows or acts on the previous one.
 */
export class LivingImpactController {
  private state: LivingImpactState = { slug: null, ...FRESH_STATE };
  private epoch = 0;
  private loadSeq = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private lastLoadAt = 0;
  private handoffAttempts = 0;
  private destroyed = false;
  private readonly listeners = new Set<() => void>();

  constructor(private readonly host: LivingImpactHost) {}

  readonly getState = (): LivingImpactState => this.state;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  destroy(): void {
    this.destroyed = true;
    this.epoch++;
    this.clearTimer();
    this.listeners.clear();
  }

  setSlug(slug: string | null): void {
    if (slug === this.state.slug) return;
    this.epoch++;
    this.clearTimer();
    this.lastLoadAt = 0;
    this.state = { slug, ...FRESH_STATE };
    this.emit();
  }

  /** Feeds the cheap per-design status; loads the full report only when a run needs watching. */
  setSyncItem(item: DesignSyncItem | null): void {
    if (item && item.slug !== this.state.slug) return;
    this.patch({ syncItem: item });
    if (this.state.report || this.state.loading || !item) return;
    if (item.livingStatus === "running" || item.livingSummaryStatus === "running" || item.livingCandidateReady) {
      void this.load();
    }
  }

  open(focusId: string | null = null): void {
    if (!this.host.api().getLivingImpact || !this.state.slug) return;
    this.patch({ open: true, focusId, focusSeq: this.state.focusSeq + 1 });
    void this.load();
  }

  close(): void {
    if (this.state.open) this.patch({ open: false, focusId: null, confirm: null, scopeDraft: null, scopeError: null });
  }

  /** Re-checks after the canvas regains focus or the design files change. Runs git only, never a model. */
  recheck(minIntervalMs = 0): void {
    const { report, syncItem, open } = this.state;
    if (!report && !open && !syncItem?.livingStatus) return;
    if (Date.now() - this.lastLoadAt < minIntervalMs) return;
    void this.load();
  }

  async load(options?: { fetchOrigin?: boolean }): Promise<void> {
    const slug = this.state.slug;
    const getLivingImpact = this.host.api().getLivingImpact;
    if (!slug || !getLivingImpact || this.destroyed) return;
    const fetchOrigin = Boolean(options?.fetchOrigin);
    if (fetchOrigin && this.state.fetching) return;
    const epoch = this.epoch;
    const seq = ++this.loadSeq;
    this.clearTimer();
    this.lastLoadAt = Date.now();
    this.patch({ loading: !this.state.report, ...(fetchOrigin ? { fetching: true, fetchFailed: false, error: null } : {}) });
    try {
      const report = await getLivingImpact(slug, fetchOrigin ? { fetchOrigin } : undefined);
      if (epoch !== this.epoch) return;
      if (fetchOrigin) this.patch({ fetching: false });
      if (seq !== this.loadSeq) {
        // A quicker check overtook the fetch and may have read the ref before it moved.
        if (fetchOrigin) void this.load();
        return;
      }
      if (report.slug !== slug) return;
      const nextFetchFailed = fetchOrigin ? !report.originFetched : report.originFetched ? false : this.state.fetchFailed;
      this.patch({ report, loading: false, fetchFailed: nextFetchFailed, error: null });
    } catch (error) {
      if (epoch !== this.epoch) return;
      if (fetchOrigin) this.patch({ fetching: false, fetchFailed: true });
      if (seq !== this.loadSeq) return;
      this.patch({ loading: false, error: describe(error) });
    }
    this.schedule();
  }

  toggleSelected(artboardId: string): void {
    const deselected = new Set(this.state.deselected);
    if (!deselected.delete(artboardId)) deselected.add(artboardId);
    this.patch({ deselected });
  }

  // ---- Model runs ----

  requestSummary(force = false): Promise<void> {
    return this.requestModelRun("summary", force);
  }

  requestRefresh(): Promise<void> {
    if (selectedForRefresh(this.state).length === 0) return Promise.resolve();
    return this.requestModelRun("refresh", false);
  }

  cancelConfirm(): void {
    this.patch({ confirm: null });
  }

  confirmModelRun(): Promise<void> {
    const confirm = this.state.confirm;
    if (!confirm?.anchors) return Promise.resolve();
    return this.act(confirm.action, (slug) => this.runModel(slug, confirm.action, confirm.force, confirm.anchors));
  }

  private requestModelRun(action: LivingModelAction, force: boolean): Promise<void> {
    return this.act(action, async (slug, current) => {
      await this.host.flushEdits(slug);
      if (!current()) return;
      if (!this.state.report?.authState.authorized) {
        // Confirm against what is on disk right now, not against a preview taken before the edits settled.
        await this.load();
        if (!current() || !this.state.report) return;
      }
      if (!this.state.report?.authState.authorized) {
        this.promptConfirm(action, force);
        return;
      }
      await this.runModel(slug, action, force, null);
    });
  }

  private promptConfirm(action: LivingModelAction, force: boolean): void {
    const report = this.state.report;
    if (report) this.patch({ confirm: { action, force, anchors: confirmAnchors(report) } });
  }

  private async runModel(
    slug: string,
    action: LivingModelAction,
    force: boolean,
    anchors: LivingConfirmAnchors | null,
  ): Promise<void> {
    const api = this.host.api();
    const epoch = this.epoch;
    const boundAnchors = anchors ?? expectedAnchors(this.state.report);
    try {
      const result =
        action === "summary"
          ? await api.summarizeLivingImpact?.(slug, { ...(force ? { force } : {}), ...(boundAnchors ?? {}) })
          : await api.startLivingRefresh?.(slug, selectedForRefresh(this.state), boundAnchors);
      if (epoch !== this.epoch) return;
      this.patch({ confirm: null });
      if (result?.error) throw new Error(result.error);
      await this.load();
    } catch (error) {
      if (epoch !== this.epoch) return;
      await this.load();
      if (epoch !== this.epoch) return;
      this.patch({ error: describe(error) });
      // The host refused a stale confirmation: ask again about the state now on screen.
      if (this.state.report && !this.state.report.authState.authorized) this.promptConfirm(action, force);
      else this.patch({ confirm: null });
    }
  }

  // ---- Alignment ----

  markAligned(artboardIds?: readonly string[]): Promise<void> {
    return this.act("align", async (slug, current) => {
      const mark = this.host.api().markLivingAligned;
      if (!mark) return;
      if (!this.state.report) await this.load();
      const report = this.state.report;
      if (!current()) return;
      if (!report?.targetCommit) throw new Error(this.state.error ?? report?.error ?? "No committed code to align with.");
      if (alignBlocked(this.state, artboardIds)) return;
      const result = await mark(slug, {
        ...(artboardIds ? { artboardIds: [...artboardIds] } : {}),
        targetCommit: report.targetCommit,
      });
      if (!current()) return;
      const changed = report.artboards.filter(
        (board) => board.status !== "fresh" && result.alignedArtboardIds.includes(board.artboardId),
      );
      await this.load();
      if (!current()) return;
      this.host.onLivingChanged(slug);
      this.host.notify({
        kind: "aligned",
        count: changed.length,
        undo: this.undoAlign(slug, report, result.alignedArtboardIds, result.undoSnapshot),
      });
    });
  }

  private undoAlign(
    slug: string,
    report: LivingImpactReport,
    alignedIds: readonly string[],
    undoSnapshot?: LivingBaselineSnapshot,
  ): (() => void) | null {
    if (undoSnapshot && this.host.api().restoreLivingBaselines) {
      return () => {
        if (this.state.slug !== slug) return;
        void this.act("align", async (_, current) => {
          const restore = this.host.api().restoreLivingBaselines;
          if (!restore) return;
          const res = await restore(slug, undoSnapshot);
          if (!current()) return;
          if (!res.restored) {
            this.host.notify({ kind: "error", error: "Could not undo alignment because the design changed." });
            await this.load();
            return;
          }
          this.host.notify({ kind: "align_undone" });
          await this.load();
          this.host.onLivingChanged(slug);
        });
      };
    }
    const byBaseline = new Map<string, string[]>();
    for (const board of report.artboards) {
      if (!alignedIds.includes(board.artboardId)) continue;
      if (!board.reflectedCommit || board.status === "unknown") return null;
      byBaseline.set(board.reflectedCommit, [...(byBaseline.get(board.reflectedCommit) ?? []), board.artboardId]);
    }
    if (byBaseline.size === 0) return null;
    return () => {
      if (this.state.slug !== slug) return;
      void this.act("align", async (_, current) => {
        const mark = this.host.api().markLivingAligned;
        if (!mark) return;
        for (const [targetCommit, artboardIds] of byBaseline) await mark(slug, { artboardIds, targetCommit });
        if (!current()) return;
        this.host.notify({ kind: "align_undone" });
        await this.load();
        this.host.onLivingChanged(slug);
      });
    };
  }

  // ---- Screenshot handoff ----

  sendRecapture(artboardIds: readonly string[]): Promise<void> {
    return this.act("handoff", async (slug, current) => {
      const report = this.state.report;
      if (!report?.targetCommit || artboardIds.length === 0) return;
      const targetCommit = report.targetCommit;
      const again = artboardIds.some((id) => this.state.handedOff[id] === targetCommit);
      const attempt = again ? ++this.handoffAttempts : 0;
      const { manifest, storagePath } = this.host.designContext(slug);
      const text = recapturePrompt({ slug, manifest, storagePath, report, artboardIds });
      const sent = await this.host.sendToChat(slug, (agentId) => ({
        text,
        messageId: buildStableMessageId("living-recapture", slug, [
          agentId,
          targetCommit,
          ...artboardIds,
          ...(attempt ? [`again:${attempt}`] : []),
        ]),
      }));
      if (!sent || !current()) return;
      this.patch({
        handedOff: { ...this.state.handedOff, ...Object.fromEntries(artboardIds.map((id) => [id, targetCommit])) },
      });
      this.host.notify({ kind: "handed_off", agentId: sent.agentId, agentTitle: sent.title, count: artboardIds.length });
    });
  }

  // ---- Scopes ----

  setKind(artboardId: string, kind: "html" | "screenshot"): Promise<void> {
    return this.act("scopes", async (slug, current) => {
      await this.host.api().updateLivingScopes?.(slug, { artboards: { [artboardId]: { kind } } });
      if (current()) await this.load();
    });
  }

  suggestScopes(): Promise<void> {
    return this.act("suggest", async (slug, current) => {
      const suggested = await this.host.api().suggestLivingScopes?.(slug);
      if (!suggested || !current()) return;
      this.patch({
        scopeError: null,
        scopeDraft: {
          shared: suggested.sharedWatchPaths.join("\n"),
          boards: Object.fromEntries(
            Object.entries(suggested.artboards).map(([id, scope]) => [id, scope.watchPaths.join("\n")]),
          ),
        },
      });
    });
  }

  /** Edits the draft without notifying: the text field already shows what the user typed. */
  editScope(target: { artboardId: string } | "shared", text: string): void {
    const draft = this.state.scopeDraft;
    if (!draft) return;
    const scopeDraft =
      target === "shared"
        ? { ...draft, shared: text }
        : { ...draft, boards: { ...draft.boards, [target.artboardId]: text } };
    this.state = { ...this.state, scopeDraft };
  }

  cancelScopes(): void {
    this.patch({ scopeDraft: null, scopeError: null });
  }

  applyScopes(): Promise<void> {
    const draft = this.state.scopeDraft;
    if (!draft) return Promise.resolve();
    const shared = parsePaths(draft.shared);
    if (shared.invalid) {
      this.patch({ scopeError: { kind: "invalid_path", path: shared.invalid } });
      return Promise.resolve();
    }
    const artboards: Record<string, { watchPaths: string[] }> = {};
    for (const [id, text] of Object.entries(draft.boards)) {
      const parsed = parsePaths(text);
      if (parsed.invalid) {
        this.patch({ scopeError: { kind: "invalid_path", path: parsed.invalid } });
        return Promise.resolve();
      }
      artboards[id] = { watchPaths: parsed.paths };
    }
    if (!Object.values(artboards).some((scope) => scope.watchPaths.length > 0)) {
      this.patch({ scopeError: { kind: "no_board_paths" } });
      return Promise.resolve();
    }
    return this.act("scopes", async (slug, current) => {
      await this.host.api().updateLivingScopes?.(slug, { sharedWatchPaths: shared.paths, artboards });
      if (!current()) return;
      this.patch({ scopeDraft: null, scopeError: null });
      this.host.notify({ kind: "scopes_saved" });
      await this.load();
      this.host.onLivingChanged(slug);
    });
  }

  // ---- Staged update ----

  settleCandidate(action: "apply" | "discard"): Promise<void> {
    const runId = livingBar(this.state)?.runId ?? null;
    return this.act("candidate", async (slug, current) => {
      const settle = this.host.api().applyLivingCandidate;
      if (!settle) return;
      await this.host.flushEdits(slug);
      const result = await settle(slug, action, runId);
      if (!current()) return;
      if (action === "discard") {
        if (result.error) this.host.notify({ kind: "error", error: result.error });
        else this.host.notify({ kind: "discarded" });
      } else if (result.status === "applied") {
        this.host.notify({ kind: "applied" });
        await this.host.onDesignChanged(slug);
      } else this.host.notify({ kind: "blocked", status: result.status, error: result.error ?? null });
      if (!current()) return;
      await this.load();
      this.host.onLivingChanged(slug);
    });
  }

  // ---- Internals ----

  private async act(
    busy: Exclude<LivingBusy, null>,
    task: (slug: string, current: () => boolean) => Promise<void>,
  ): Promise<void> {
    const slug = this.state.slug;
    if (!slug || this.state.busy || this.destroyed) return;
    const epoch = this.epoch;
    const current = () => epoch === this.epoch;
    this.patch({ busy, error: null });
    try {
      await task(slug, current);
    } catch (error) {
      if (!current()) return;
      const message = describe(error);
      if (this.state.open) this.patch({ error: message });
      else this.host.notify({ kind: "error", error: message });
    } finally {
      if (current()) this.patch({ busy: null });
    }
  }

  private schedule(): void {
    this.clearTimer();
    const report = this.state.report;
    const running = report?.summaryRun?.status === "running" || report?.pendingRefresh?.status === "running";
    if (!running || this.destroyed) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.host.isVisible?.() === false) this.schedule();
      else void this.load();
    }, this.host.pollMs ?? 2500);
  }

  private clearTimer(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private patch(next: Partial<LivingImpactState>): void {
    this.state = { ...this.state, ...next };
    this.emit();
  }

  private emit(): void {
    if (this.destroyed) return;
    for (const listener of this.listeners) listener();
  }
}
