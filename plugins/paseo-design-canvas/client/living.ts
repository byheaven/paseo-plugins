import type { Manifest } from "../shared/design";
import { buildStableMessageId } from "../shared/prompts";
import type { LivingArtboardImpact, LivingBaselineSnapshot, LivingImpactReport } from "../shared/rpc";

export type Translate = (key: string, values?: Record<string, string>) => string;

/** The Living Design calls a canvas binds to its workspace. A read-only canvas leaves them undefined. */
export interface LivingApi {
  getLivingImpact?(slug: string, options?: { fetchOrigin?: boolean }): Promise<LivingImpactReport>;
  syncLivingDesign?(slug: string): Promise<{
    report: LivingImpactReport;
    refreshingArtboardIds: string[];
    recaptureArtboardIds: string[];
    paused: "comments" | "conflict" | null;
    error: string | null;
  }>;
  recordLivingRecapture?(
    slug: string,
    recapture: { agentId: string; targetCommit: string; artboardIds: string[] },
  ): Promise<unknown>;
  applyLivingCandidate?(
    slug: string,
    expectedRunId: string,
  ): Promise<{ status: string; undoRunId: string | null; error?: string | null }>;
  undoLivingRefresh?(slug: string, runId: string): Promise<unknown>;
  markLivingAligned?(
    slug: string,
    options: { targetCommit: string },
  ): Promise<{ undoSnapshot?: LivingBaselineSnapshot }>;
  restoreLivingBaselines?(slug: string, snapshot: LivingBaselineSnapshot): Promise<unknown>;
}

export interface LivingState {
  slug: string | null;
  report: LivingImpactReport | null;
  busy: "sync" | "apply" | "ignore" | "undo" | null;
  /** A finished update that could not be installed after several tries. */
  stuckRunId?: string | null;
}

export type LivingNotice =
  | { kind: "applied"; count: number; names: string[]; undo: (() => void) | null }
  | { kind: "ignored"; undo: (() => void) | null }
  | { kind: "undone" }
  | { kind: "up_to_date" }
  | { kind: "offline" }
  | { kind: "error"; error: string };

/** An update lands about a minute after the click, when the user may be looking elsewhere: leave time to take it back. */
export const NOTICE_ACTION_MS = 20_000;

export interface LivingHost {
  api(): LivingApi;
  /** Saves unsaved canvas edits, so an update starts from what the user sees. */
  flushEdits(slug: string): Promise<void>;
  /** Whether the user is in the middle of something on one of these artboards. */
  isEditing(slug: string, artboardIds: readonly string[]): boolean;
  /** Sends to the open chat, or starts one. */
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

const RUN_POLL_MS = 2_500;
/** Recapturing takes minutes, and only its end matters. */
const RECAPTURE_POLL_FACTOR = 4;
const FETCH_EVERY_MS = 5 * 60_000;
const MAX_APPLY_ATTEMPTS = 3;

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// ---- Derived view data -----------------------------------------------------------------------

export interface LivingBar {
  kind:
    | "checking"
    | "stale"
    | "unknown"
    | "failed"
    | "running"
    | "recapturing"
    | "recapture_stopped"
    | "comments"
    | "edited";
  count: number;
  total: number;
  /** Titles of the artboards this bar refers to, when naming them removes ambiguity. */
  names?: string[];
  /** The chat recapturing the screenshots, or waiting on follow-up for them. */
  agentId?: string;
}

export type ArtboardLivingStatus = "stale" | "syncing" | "recapturing" | "needs_chat";

export function isLivingBarWorking(bar: LivingBar | null): boolean {
  return bar !== null && (bar.kind === "checking" || bar.kind === "running" || bar.kind === "recapturing");
}

function recapturingIds(report: LivingImpactReport): ReadonlySet<string> {
  return new Set(report.recapture?.active ? report.recapture.artboardIds : []);
}

function stoppedRecaptureIds(report: LivingImpactReport): ReadonlySet<string> {
  const recapture = report.recapture;
  if (!recapture || recapture.active) return new Set();
  if (report.targetCommit && recapture.targetCommit !== report.targetCommit) return new Set();
  return new Set(recapture.artboardIds);
}

function activeRunIds(state: LivingState): readonly string[] {
  const run = state.report?.pendingRefresh;
  if (!run) return [];
  if (run.status === "running") return run.selectedArtboardIds;
  if (run.candidateReady && run.applyWhenReady && run.status === "candidate_ready" && state.stuckRunId !== run.runId) {
    return run.selectedArtboardIds;
  }
  return [];
}

/** Artboards a sync would still have to deal with. */
function pendingBoards(report: LivingImpactReport): LivingArtboardImpact[] {
  const recapturing = recapturingIds(report);
  return report.artboards.filter(
    (board) =>
      (board.status === "stale" || (board.status === "unknown" && board.targetCommit !== null)) &&
      !recapturing.has(board.artboardId),
  );
}

function artboardTitles(report: LivingImpactReport, ids: Iterable<string>): string[] {
  const wanted = new Set(ids);
  const titles: string[] = [];
  for (const board of report.artboards) {
    if (wanted.has(board.artboardId)) titles.push(board.title || board.artboardId);
  }
  return titles;
}

/** The one line the canvas shows above the artboards, or null when the design matches the code. */
export function livingBar(state: LivingState): LivingBar | null {
  const { report, busy } = state;
  if (!report?.hasLiving || !report.livingEnabled) return null;
  const total = report.totalArtboardCount;
  if (busy === "sync") return { kind: "checking", count: 0, total };

  const runIds = activeRunIds(state);
  const recapturing = recapturingIds(report);
  if (runIds.length > 0) {
    const activeIds = new Set([...runIds, ...recapturing]);
    return {
      kind: "running",
      count: activeIds.size,
      total,
      names: artboardTitles(report, activeIds),
      ...(recapturing.size > 0 ? { agentId: report.recapture!.agentId } : {}),
    };
  }

  const run = report.pendingRefresh;
  if (run?.candidateReady && run.applyWhenReady) {
    const count = run.selectedArtboardIds.length;
    if (run.status === "candidate_ready") return { kind: "failed", count, total };
    if (run.status === "blocked_by_open_comments") return { kind: "comments", count, total };
    if (run.status === "blocked_by_local_changes") return { kind: "edited", count, total };
  }

  const pending = pendingBoards(report);
  if (pending.length === 0) {
    return recapturing.size > 0
      ? {
          kind: "recapturing",
          count: recapturing.size,
          total,
          names: artboardTitles(report, recapturing),
          agentId: report.recapture!.agentId,
        }
      : null;
  }
  if (pending.every((board) => board.openComments > 0)) {
    return { kind: "comments", count: pending.length, total };
  }
  if (run?.status === "failed") return { kind: "failed", count: pending.length, total };
  const stopped = stoppedRecaptureIds(report);
  if (stopped.size > 0 && pending.every((board) => stopped.has(board.artboardId))) {
    return {
      kind: "recapture_stopped",
      count: pending.length,
      total,
      names: pending.map((board) => board.title || board.artboardId),
      agentId: report.recapture!.agentId,
    };
  }
  const stale = pending.filter((board) => board.status === "stale");
  return stale.length > 0
    ? { kind: "stale", count: stale.length, total }
    : { kind: "unknown", count: pending.length, total };
}

/** Per-artboard Living Design indicator for canvas labels and mobile artboard pills. */
export function artboardLivingStatuses(state: LivingState): ReadonlyMap<string, ArtboardLivingStatus> {
  const report = state.report;
  if (!report?.livingEnabled) return new Map();
  const running = new Set(activeRunIds(state));
  const recapturing = recapturingIds(report);
  const stopped = stoppedRecaptureIds(report);
  const statuses = new Map<string, ArtboardLivingStatus>();
  for (const board of report.artboards) {
    if (board.status === "fresh") continue;
    if (running.has(board.artboardId)) statuses.set(board.artboardId, "syncing");
    else if (recapturing.has(board.artboardId)) statuses.set(board.artboardId, "recapturing");
    else if (stopped.has(board.artboardId)) statuses.set(board.artboardId, "needs_chat");
    else if (board.status === "stale") statuses.set(board.artboardId, "stale");
  }
  return statuses;
}

/** Artboards that carry a Living Design status mark on the canvas. */
export function staleArtboardIds(state: LivingState): ReadonlySet<string> {
  return new Set(artboardLivingStatuses(state).keys());
}

/** Label describing an artboard's current Living Design indicator. */
export function artboardLivingLabel(status: ArtboardLivingStatus, t: Translate): string {
  return status === "stale" ? t("livingBadge") : t(`livingBadge_${status}`);
}

/** The bar's sentence; both canvases show the same one. */
export function livingBarText(bar: LivingBar, t: Translate): string {
  if (bar.kind === "stale" && bar.count === bar.total) return t("livingBar_staleAll");
  if (bar.kind === "stale" && bar.count === 1) return t("livingBar_stale_one");
  if (bar.kind === "running" || bar.kind === "recapturing" || bar.kind === "recapture_stopped") {
    const first = bar.names?.[0];
    if (bar.count === 1 && first) return t(`livingBar_${bar.kind}_named`, { name: first });
    if (bar.kind === "recapture_stopped" && bar.count > 1 && first) {
      return t("livingBar_recapture_stopped_many", { name: first, rest: String(bar.count - 1) });
    }
    if (bar.count === 1) return t(`livingBar_${bar.kind}_one`);
  }
  return t(`livingBar_${bar.kind}`, { count: String(bar.count), total: String(bar.total) });
}

/** The toast for a finished action. */
export function livingNoticeText(notice: LivingNotice, t: Translate): string {
  switch (notice.kind) {
    case "applied":
      if (notice.count === 1 && notice.names[0]) {
        return t("livingNotice_applied_named", { name: notice.names[0] });
      }
      return t("livingNotice_applied", { count: String(notice.count) });
    case "error":
      return t("livingNotice_error", { error: notice.error });
    default:
      return t(`livingNotice_${notice.kind}`);
  }
}

/** The button a toast carries; both canvases offer the same one. */
export function livingNoticeAction(
  notice: LivingNotice,
  t: Translate,
): { label: string; onClick: () => void } | undefined {
  if ((notice.kind === "applied" || notice.kind === "ignored") && notice.undo) {
    return { label: t("undo"), onClick: notice.undo };
  }
  return undefined;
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
  const commit = report.targetCommit ?? target;
  const sections = boards.map((board) => {
    const files = [...new Set([...board.uiChangedPaths, ...board.sharedChangedPaths])];
    const more = files.length - HANDOFF_FILE_LIMIT;
    return [
      `- ${board.artboardId} ("${board.title}", ${board.file})`,
      ...(board.status === "unknown"
        ? [`  Never compared with the code. It follows: ${[...board.watchPaths, ...board.sharedWatchPaths].join(", ")}`]
        : [
            `  Commits: ${board.reflectedCommit}..${commit}`,
            `  Changed files: ${files.slice(0, HANDOFF_FILE_LIMIT).join(", ")}${more > 0 ? ` (+${more} more)` : ""}`,
          ]),
    ].join("\n");
  });
  const one = boards.length === 1;
  return [
    `Please recapture ${one ? "this screenshot artboard" : `these ${boards.length} screenshot artboards`} of the design "${manifest?.title ?? slug}" in ${dir}. The product code behind ${one ? "it" : "them"} changed on ${target} (${commit.slice(0, 7)}):`,
    "",
    sections.join("\n\n"),
    "",
    `These artboards show real product captures. Run the app at ${commit}, capture the same screens and states again, and replace the image files in ${dir}. Do not redraw a screen as HTML. Keep existing overlays and data-dc-id attributes.`,
    "",
    `When a capture is in place, call design_set_living for "${slug}" with markReflectedArtboardIds listing the artboards you updated${report.targetCommit ? ` and reflectedCommit set to "${report.targetCommit}"` : ""}, so the design shows them as up to date. If a screen did not visibly change, keep its image and still list it.`,
  ].join("\n");
}

// ---- Controller ------------------------------------------------------------------------------

/**
 * Keeps the open design in step with the product code, for the desktop and mobile canvases alike.
 * One call to `sync` is the user's go-ahead: it starts the run, and a finished run installs itself.
 * Every response is checked against the design it was asked for, so switching designs never shows or
 * acts on the previous one.
 */
export class LivingController {
  private state: LivingState = { slug: null, report: null, busy: null };
  private epoch = 0;
  private loadSeq = 0;
  private loading: Promise<void> = Promise.resolve();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private lastLoadAt = 0;
  private readonly fetchedAt = new Map<string, number>();
  private readonly applyAttempts = new Map<string, number>();
  private destroyed = false;
  private readonly listeners = new Set<() => void>();

  constructor(private readonly host: LivingHost) {}

  readonly getState = (): LivingState => this.state;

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
    this.state = { slug, report: null, busy: null };
    this.emit();
    void this.look();
  }

  /** Looks again after the canvas regains focus or the design files change. Runs git only, never a model. */
  recheck(minIntervalMs = 0): void {
    if (Date.now() - this.lastLoadAt >= minIntervalMs) void this.look();
  }

  /** The one click. */
  sync(): Promise<void> {
    return this.act("sync", async (slug, current) => {
      const { syncLivingDesign } = this.host.api();
      if (!syncLivingDesign) return;
      this.applyAttempts.clear();
      this.patch({ stuckRunId: null });
      const context = this.host.designContext(slug);
      await this.host.flushEdits(slug);
      if (!current()) return;
      const result = await syncLivingDesign(slug);
      if (current()) {
        this.loadSeq++;
        this.fetchedAt.set(slug, Date.now());
        this.patch({ report: result.report });
        this.host.onLivingChanged(slug);
      }
      // The click covers the screenshots too, even when another design is on screen by now.
      if (result.recaptureArtboardIds.length > 0) {
        await this.requestRecapture(slug, { ...context, report: result.report, artboardIds: result.recaptureArtboardIds });
      }
      if (!current()) return;
      if (result.error) return { kind: "error", error: result.error };
      if (result.paused || livingBar({ ...this.state, busy: null }) !== null) return;
      const reached = result.report.originFetched || result.report.targetSource === "head";
      return { kind: reached ? "up_to_date" : "offline" };
    });
  }

  /** Accepts the design as it is: the current code becomes its new baseline. */
  ignore(): Promise<void> {
    return this.act("ignore", async (slug, current) => {
      const { markLivingAligned, restoreLivingBaselines } = this.host.api();
      const targetCommit = this.state.report?.targetCommit;
      if (!markLivingAligned || !targetCommit) return;
      const { undoSnapshot } = await markLivingAligned(slug, { targetCommit });
      if (!current()) return;
      const restore = undoSnapshot && restoreLivingBaselines ? () => restoreLivingBaselines(slug, undoSnapshot) : null;
      this.host.onLivingChanged(slug);
      return { kind: "ignored", undo: restore && (() => void this.undo(slug, restore)) };
    });
  }

  private undo(slug: string, revert: () => Promise<unknown>): Promise<void> {
    if (this.state.slug !== slug) {
      return revert().then(
        () => this.host.notify({ kind: "undone" }),
        (error: unknown) => this.host.notify({ kind: "error", error: describe(error) }),
      );
    }
    return this.act("undo", async (_, current) => {
      await revert();
      if (!current()) return;
      await this.host.onDesignChanged(slug);
      this.host.onLivingChanged(slug);
      return { kind: "undone" };
    });
  }

  private async requestRecapture(slug: string, request: Omit<Parameters<typeof recapturePrompt>[0], "slug">): Promise<void> {
    if (this.destroyed) return;
    const { report, artboardIds } = request;
    const targetCommit = report.targetCommit!;
    const text = recapturePrompt({ slug, ...request });
    // Two open canvases sending the same request land as one message; asking again later is a new one.
    const previous = report.recapture ? [`after:${report.recapture.sentAt}`] : [];
    const sent = await this.host.sendToChat(slug, (agentId) => ({
      text,
      messageId: buildStableMessageId("living-recapture", slug, [agentId, targetCommit, ...artboardIds, ...previous]),
    }));
    if (!sent) return;
    await this.host.api().recordLivingRecapture?.(slug, { agentId: sent.agentId, targetCommit, artboardIds: [...artboardIds] });
  }

  /** Installs a finished run. A canvas that was closed meanwhile does it on the next open. */
  private async applyFinished(): Promise<void> {
    const run = this.state.report?.pendingRefresh;
    if (!run?.applyWhenReady || !run.candidateReady || run.status !== "candidate_ready" || !run.runId) return;
    const { runId, selectedArtboardIds } = run;
    const names = this.state.report ? artboardTitles(this.state.report, selectedArtboardIds) : [];
    const attempts = this.applyAttempts.get(runId) ?? 0;
    if (this.state.busy) return;
    if (attempts >= MAX_APPLY_ATTEMPTS) {
      if (this.state.stuckRunId !== runId) this.patch({ stuckRunId: runId });
      return;
    }
    if (this.state.slug && this.host.isEditing(this.state.slug, selectedArtboardIds)) return;
    this.applyAttempts.set(runId, attempts + 1);
    await this.act("apply", async (slug, current) => {
      const { applyLivingCandidate, undoLivingRefresh } = this.host.api();
      if (!applyLivingCandidate) return;
      await this.host.flushEdits(slug);
      if (!current()) return;
      const result = await applyLivingCandidate(slug, runId);
      // Not applied: another canvas was faster, or something now blocks it. The next look tells which.
      if (result.status !== "applied" || !current()) return;
      const { undoRunId } = result;
      const revert = undoRunId && undoLivingRefresh ? () => undoLivingRefresh(slug, undoRunId) : null;
      // It is installed either way, so a failed reload must not cost the user their Undo.
      await Promise.resolve(this.host.onDesignChanged(slug)).catch(() => {});
      if (!current()) return;
      this.host.onLivingChanged(slug);
      return { kind: "applied", count: selectedArtboardIds.length, names, undo: revert && (() => void this.undo(slug, revert)) };
    });
  }

  // ---- Internals ----

  /** Shows what is known locally right away, then asks origin once in a while. */
  private async look(): Promise<void> {
    // The running action ends with a look of its own.
    if (this.state.busy) return;
    await this.load();
    const { slug, report } = this.state;
    const due = slug && Date.now() - (this.fetchedAt.get(slug) ?? 0) >= FETCH_EVERY_MS;
    if (due && report?.hasLiving && report.livingEnabled && report.sourceBranch) {
      this.fetchedAt.set(slug, Date.now());
      await this.load({ fetchOrigin: true });
    }
    // Only now: upstream may have dropped the commit a finished run was made for.
    await this.applyFinished();
  }

  private async loadAndApply(): Promise<void> {
    if (this.state.busy) return;
    await this.load();
    await this.applyFinished();
  }

  private load(options?: { fetchOrigin: true }): Promise<void> {
    const loading = this.fetchReport(options);
    this.loading = loading;
    return loading;
  }

  private async fetchReport(options?: { fetchOrigin: true }): Promise<void> {
    const slug = this.state.slug;
    const getLivingImpact = this.host.api().getLivingImpact;
    if (!slug || !getLivingImpact || this.destroyed) return;
    const epoch = this.epoch;
    const seq = ++this.loadSeq;
    this.clearTimer();
    this.lastLoadAt = Date.now();
    const report = await getLivingImpact(slug, options).catch(() => null);
    if (epoch !== this.epoch) return;
    if (seq !== this.loadSeq) {
      // A quicker look overtook the fetch and may have read the branch before it moved.
      return options ? this.load() : this.loading;
    }
    // A failed look keeps the last known state; clicking sync reports what is wrong.
    if (report?.slug === slug) this.patch({ report });
    this.schedule();
  }

  /** Runs one action. What it returns is announced once the bar shows the outcome too. */
  private async act(
    busy: Exclude<LivingState["busy"], null>,
    task: (slug: string, current: () => boolean) => Promise<LivingNotice | void>,
  ): Promise<void> {
    const slug = this.state.slug;
    if (!slug || this.state.busy || this.destroyed) return;
    const epoch = this.epoch;
    const current = () => epoch === this.epoch;
    this.patch({ busy });
    const notice = await task(slug, current).catch((error: unknown): LivingNotice => ({ kind: "error", error: describe(error) }));
    if (!current()) return;
    // Until the outcome is known, the old report would invite the same action again.
    await this.load();
    if (!current()) return;
    this.patch({ busy: null });
    if (notice) this.host.notify(notice);
    // A refused install waits for the next look instead of trying again at once.
    if (busy !== "apply") await this.applyFinished();
  }

  private schedule(): void {
    this.clearTimer();
    const { report } = this.state;
    if (!report || this.destroyed) return;
    const run = report.pendingRefresh;
    const poll = this.host.pollMs ?? RUN_POLL_MS;
    const wait =
      run?.status === "running" || (run?.applyWhenReady && run.candidateReady)
        ? poll
        : report.recapture?.active
          ? poll * RECAPTURE_POLL_FACTOR
          : null;
    if (wait === null) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.host.isVisible?.() === false) this.schedule();
      else void this.loadAndApply();
    }, wait);
  }

  private clearTimer(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private patch(next: Partial<LivingState>): void {
    this.state = { ...this.state, ...next };
    this.emit();
  }

  private emit(): void {
    if (this.destroyed) return;
    for (const listener of this.listeners) listener();
  }
}
