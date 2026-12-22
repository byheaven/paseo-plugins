import type { LivingArtboardImpact, LivingImpactReport } from "../../shared/rpc";
import { icon, type IconName } from "../icons";
import {
  alignBlocked,
  changedFiles,
  groupArtboards,
  isRefreshable,
  type LivingImpactController,
  type LivingImpactState,
  type LivingModelAction,
  modelLabel,
  refreshBlock,
  scopeErrorText,
  screenshotsToRecapture,
  selectedForRefresh,
  shortCommit,
  summaryFor,
  type Translate,
  unknownReason,
} from "../living-impact";

export interface LivingPanelOptions {
  doc: Document;
  t: Translate;
  controller: LivingImpactController;
  onFocusBoard(artboardId: string): void;
  /** The chat a recapture request goes to; null means a new chat is created for it. */
  chatTarget(): { title: string } | null;
}

const INLINE_FILES = 3;

/** The impact panel shown in the canvas side drawer. */
export function createLivingPanel(options: LivingPanelOptions): { node: HTMLDivElement; render(): void } {
  const { doc, t, controller } = options;
  const node = doc.createElement("div");
  node.className = "dc-pane dc-impact";
  node.dataset.testid = "design-canvas-impact-panel";
  const scroll = make("div", "dc-impact-scroll");
  const foot = make("div", "dc-side-foot dc-impact-foot");
  node.append(scroll, foot);

  const expanded = new Set<string>();
  let focusedSeq = 0;

  function make<K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text?: string): HTMLElementTagNameMap[K] {
    const element = doc.createElement(tag);
    if (className) element.className = className;
    if (text !== undefined) element.textContent = text;
    return element;
  }

  function action(
    key: string,
    label: string,
    onClick: () => void,
    opts: { icon?: IconName; className?: string; disabled?: boolean; title?: string } = {},
  ): HTMLButtonElement {
    const btn = make("button", opts.className ?? "dc-btn dc-outline");
    btn.type = "button";
    btn.dataset.key = key;
    btn.dataset.testid = `design-canvas-impact-${key}`;
    if (opts.icon) btn.innerHTML = icon(opts.icon);
    btn.append(make("span", "", label));
    btn.disabled = Boolean(opts.disabled);
    if (opts.title) btn.title = opts.title;
    btn.addEventListener("click", (event) => {
      event.stopPropagation();
      onClick();
    });
    return btn;
  }

  function fold(key: string, label: string, className = "dc-fold"): HTMLDetailsElement {
    const details = make("details", className);
    details.open = expanded.has(key);
    const summary = make("summary", "", label);
    summary.dataset.key = `fold:${key}`;
    details.append(summary);
    details.addEventListener("toggle", () => {
      if (details.open) expanded.add(key);
      else expanded.delete(key);
    });
    return details;
  }

  function fileRow(path: string, tag?: string): HTMLElement {
    const row = make("div", "dc-file");
    row.title = path;
    const cut = path.lastIndexOf("/");
    row.append(make("span", "dc-file-name", cut >= 0 ? path.slice(cut + 1) : path));
    if (cut > 0) row.append(make("span", "dc-file-dir", path.slice(0, cut)));
    if (tag) row.append(make("span", "dc-file-tag", tag));
    return row;
  }

  function confirmBox(state: LivingImpactState, report: LivingImpactReport, wanted: LivingModelAction): HTMLElement | null {
    if (state.confirm?.action !== wanted) return null;
    const box = make("div", "dc-impact-confirm");
    box.dataset.testid = "design-canvas-impact-confirm";
    box.setAttribute("role", "group");
    const pulled = report.authState.source === "remote_pull" || report.authState.source === "remote_sync";
    const row = make("div", "dc-impact-actions");
    row.append(
      action("confirm-run", t("livingConfirmRun"), () => void controller.confirmModelRun(), {
        className: "dc-btn dc-primary",
        disabled: state.busy !== null || !state.confirm.anchors,
      }),
      action("confirm-cancel", t("cancel"), () => controller.cancelConfirm(), { className: "dc-btn" }),
    );
    const confirmKey = pulled ? `livingConfirmPulled_${wanted}` : `livingConfirmChanged_${wanted}`;
    const confirmVars = {
      model: modelLabel(report.resolvedModelPreview),
      count: String(selectedForRefresh(state).length),
    };
    box.append(
      make("p", "dc-impact-confirm-text", t(confirmKey, confirmVars)),
      row,
    );
    return box;
  }

  function targetRow(state: LivingImpactState, report: LivingImpactReport): HTMLElement {
    const row = make("div", "dc-impact-target");
    const ref = report.targetSource === "origin" ? `origin/${report.sourceBranch ?? ""}` : "HEAD";
    const text = make("span", "dc-impact-ref");
    text.append(make("b", "", ref), make("code", "", shortCommit(report.targetCommit)));
    text.title =
      report.targetSource === "origin"
        ? t(report.originFetched ? "livingTargetFetchedHint" : "livingTargetOriginHint")
        : t("livingTargetHeadHint");
    row.append(
      text,
      action("fetch", t(state.fetching ? "livingFetching" : "livingFetch"), () => void controller.load({ fetchOrigin: true }), {
        icon: "refresh",
        className: "dc-btn dc-mini",
        disabled: state.fetching || !report.sourceBranch,
      }),
    );
    return row;
  }

  function scopeEditor(state: LivingImpactState, report: LivingImpactReport): HTMLElement {
    const draft = state.scopeDraft!;
    const box = make("div", "dc-impact-card dc-scope-editor");
    box.dataset.testid = "design-canvas-impact-scope-editor";
    box.append(make("b", "", t("livingScopeTitle")), make("p", "dc-muted", t("livingScopeHint")));
    const field = (key: string, label: string, value: string, onInput: (text: string) => void, placeholder: string) => {
      const wrap = make("label", "dc-scope-field");
      const input = make("textarea", "dc-textarea dc-scope-input");
      input.value = value;
      input.rows = Math.min(5, Math.max(1, value.split("\n").length));
      input.placeholder = placeholder;
      input.spellcheck = false;
      input.dataset.key = `scope:${key}`;
      input.addEventListener("input", () => onInput(input.value));
      wrap.append(make("span", "", label), input);
      box.append(wrap);
    };
    for (const board of report.artboards) {
      field(
        board.artboardId,
        board.title,
        draft.boards[board.artboardId] ?? "",
        (text) => controller.editScope({ artboardId: board.artboardId }, text),
        t("livingScopeBoardEmpty"),
      );
    }
    field("shared", t("livingScopeShared"), draft.shared, (text) => controller.editScope("shared", text), t("livingScopeSharedEmpty"));
    if (state.scopeError) box.append(errorLine(scopeErrorText(state, t)!));
    const row = make("div", "dc-impact-actions");
    row.append(
      action("scope-apply", t("livingScopeApply"), () => void controller.applyScopes(), {
        className: "dc-btn dc-primary",
        disabled: state.busy !== null,
      }),
      action("scope-cancel", t("livingScopeCancel"), () => controller.cancelScopes(), { className: "dc-btn" }),
    );
    box.append(row);
    return box;
  }

  function coarseCard(state: LivingImpactState): HTMLElement {
    const box = make("div", "dc-impact-card dc-impact-quiet");
    box.dataset.testid = "design-canvas-impact-coarse";
    box.append(
      make("p", "", t("livingCoarseBody")),
      action("split", t(state.busy === "suggest" ? "livingCoarseWorking" : "livingCoarseAction"), () => void controller.suggestScopes(), {
        icon: "layers",
        disabled: state.busy !== null,
      }),
    );
    return box;
  }

  function errorLine(text: string): HTMLElement {
    const line = make("p", "dc-impact-error", text);
    line.setAttribute("role", "alert");
    return line;
  }

  function summaryCard(state: LivingImpactState, report: LivingImpactReport): HTMLElement {
    const box = make("div", "dc-impact-card");
    box.dataset.testid = "design-canvas-impact-summary-card";
    const head = make("div", "dc-impact-card-head");
    head.append(make("b", "", t("livingSummaryTitle")));
    const model = report.summary?.resolvedModel ?? report.summaryRun?.resolvedModel ?? report.resolvedModelPreview;
    if (model) {
      const pill = make("span", "dc-impact-pill", modelLabel(model));
      pill.title = t("livingModelHint");
      head.append(pill);
    }
    box.append(head);

    const running = report.summaryRun?.status === "running" || state.busy === "summary";
    if (running) {
      const line = make("p", "dc-impact-working");
      line.setAttribute("role", "status");
      line.append(make("span", "dc-dot"), doc.createTextNode(t("livingSummaryRunning")));
      box.append(line);
      return box;
    }
    if (report.summary) {
      box.append(make("p", "dc-impact-overview", report.summary.overview));
      if (state.confirm?.action !== "summary") {
        head.append(
          make("span", "dc-spacer"),
          action("summary-again", t("livingSummaryAgain"), () => void controller.requestSummary(true), {
            className: "dc-btn dc-mini",
            disabled: state.busy !== null || Boolean(report.resolvedModelError),
          }),
        );
      }
    } else {
      if (report.summaryRun?.status === "failed") {
        box.append(errorLine(t("livingSummaryFailed", { error: report.summaryRun.error ?? "" })));
      } else box.append(make("p", "dc-muted", t("livingSummaryIntro")));
      if (state.confirm?.action !== "summary") {
        box.append(
          action("summary", t("livingSummaryAction"), () => void controller.requestSummary(), {
            icon: "sparkles",
            disabled: state.busy !== null || Boolean(report.resolvedModelError),
          }),
        );
      }
    }
    if (report.resolvedModelError) box.append(errorLine(t("livingModelUnavailable")));
    const confirm = confirmBox(state, report, "summary");
    if (confirm) box.append(confirm);
    return box;
  }

  function boardCard(state: LivingImpactState, report: LivingImpactReport, board: LivingArtboardImpact): HTMLElement {
    const id = board.artboardId;
    const card = make("div", "dc-impact-card dc-impact-board");
    card.dataset.artboard = id;
    card.dataset.testid = `design-canvas-impact-board-${id}`;
    const pending = report.pendingRefresh;
    const inPending = Boolean(
      pending && (pending.status === "running" || pending.candidateReady) && pending.selectedArtboardIds.includes(id),
    );

    const head = make("div", "dc-impact-card-head");
    if (isRefreshable(board) && report.livingEnabled) {
      const box = make("input", "dc-impact-check");
      box.type = "checkbox";
      box.checked = !state.deselected.has(id);
      box.disabled = Boolean(refreshBlock(state));
      box.dataset.key = `check:${id}`;
      box.setAttribute("aria-label", t("livingSelectBoard", { title: board.title }));
      box.addEventListener("change", () => controller.toggleSelected(id));
      head.append(box);
    }
    const title = make("button", "dc-impact-title", board.title);
    title.type = "button";
    title.dataset.key = `title:${id}`;
    title.title = t("livingShowOnCanvas");
    title.addEventListener("click", () => options.onFocusBoard(id));
    head.append(title);
    if (inPending) {
      head.append(make("span", "dc-impact-pill", t(pending!.status === "running" ? "livingBoardRefreshing" : "livingBoardStaged")));
    }
    const summary = summaryFor(report, id);
    if (summary) {
      const level = make("span", "dc-impact-pill dc-impact-level", t(`livingImpact_${summary.visualImpact}`));
      level.dataset.level = summary.visualImpact;
      head.append(level);
    }
    const kind = make("span", `dc-impact-kind dc-kind-${board.kind}`, t(board.kind === "html" ? "livingKindHtml" : "livingKindScreenshot"));
    kind.title = t(board.kindSource === "explicit" ? "livingKindExplicit" : "livingKindAuto");
    head.append(kind);
    card.append(head);

    if (summary) {
      card.append(make("p", "dc-impact-headline", summary.headline));
      if (summary.bullets.length > 0) {
        const list = make("ul", "dc-impact-bullets");
        for (const bullet of summary.bullets) list.append(make("li", "", bullet));
        card.append(list);
      }
    }

    if (board.status === "unknown") {
      card.append(make("p", "dc-muted", t(`livingUnknown_${unknownReason(board)}`)));
    } else {
      const files = changedFiles(board);
      const rows = files.map((path) => fileRow(path, board.uiChangedPaths.includes(path) ? undefined : t("livingFileShared")));
      if (summary) {
        const all = fold(`files:${id}`, t("livingFilesChanged", { count: String(files.length) }));
        all.append(...rows);
        card.append(all);
      } else {
        const list = make("div", "dc-files");
        list.append(...rows.slice(0, INLINE_FILES));
        card.append(list);
        if (rows.length > INLINE_FILES) {
          const rest = fold(`files:${id}`, t("livingFilesMore", { count: String(rows.length - INLINE_FILES) }));
          rest.append(...rows.slice(INLINE_FILES));
          card.append(rest);
        }
      }
    }
    if (board.filteredPaths.length > 0) {
      const filtered = fold(`filtered:${id}`, t("livingFiltered", { count: String(board.filteredPaths.length) }));
      filtered.append(...board.filteredPaths.map((entry) => fileRow(entry.path, t(`livingFiltered_${entry.reason}`))));
      card.append(filtered);
    }
    if (board.dirtyPaths.length > 0) {
      const dirty = fold(`dirty:${id}`, t("livingDirty", { count: String(board.dirtyPaths.length) }));
      dirty.append(...board.dirtyPaths.map((path) => fileRow(path)));
      card.append(dirty);
    }

    const actions = make("div", "dc-impact-actions");
    const blocked = alignBlocked(state, [id]);
    if (board.kind === "screenshot" && board.status === "stale") {
      const sent = state.handedOff[id] === report.targetCommit;
      actions.append(
        action(`recapture-${id}`, t(sent ? "livingRecaptureAgain" : "livingRecapture"), () => void controller.sendRecapture([id]), {
          icon: "send",
          disabled: state.busy !== null,
          title: recaptureHint(),
        }),
      );
      if (sent) card.append(make("p", "dc-muted", t("livingRecaptureSent")));
    }
    actions.append(
      action(`align-${id}`, t("livingMarkAligned"), () => void controller.markAligned([id]), {
        className: "dc-btn",
        icon: "check",
        disabled: state.busy !== null || blocked || !report.targetCommit,
        title: t(blocked ? "livingAlignBlocked" : "livingMarkAlignedHint"),
      }),
      make("span", "dc-spacer"),
      action(
        `kind-${id}`,
        t(board.kind === "html" ? "livingKindToScreenshot" : "livingKindToHtml"),
        () => void controller.setKind(id, board.kind === "html" ? "screenshot" : "html"),
        {
          className: "dc-btn dc-mini",
          disabled: state.busy !== null || blocked,
          title: t(board.kind === "html" ? "livingKindToScreenshotHint" : "livingKindToHtmlHint"),
        },
      ),
    );
    card.append(actions);
    return card;
  }

  function recaptureHint(): string {
    const target = options.chatTarget();
    return target ? t("livingRecaptureTo", { agent: target.title }) : t("livingRecaptureNew");
  }

  function renderBody(state: LivingImpactState): HTMLElement[] {
    const report = state.report;
    if (!report) {
      if (state.error) {
        return [errorLine(state.error), action("retry", t("livingRetry"), () => void controller.load(), { icon: "refresh" })];
      }
      const line = make("p", "dc-impact-working");
      line.setAttribute("role", "status");
      line.append(make("span", "dc-dot"), doc.createTextNode(t("livingChecking")));
      return [line];
    }
    if (!report.hasLiving) return [make("p", "dc-muted", t("livingNotTracked"))];

    const parts: HTMLElement[] = [targetRow(state, report)];
    if (state.fetchFailed) {
      const warn = make("p", "dc-impact-warn", t("livingFetchFailed"));
      warn.dataset.testid = "design-canvas-impact-fetch-failed";
      warn.setAttribute("role", "status");
      parts.push(warn);
    }
    if (state.error) parts.push(errorLine(t("error", { error: state.error })));
    if (report.pendingRefresh?.status === "failed") {
      parts.push(errorLine(t("livingRefreshFailed", { error: report.pendingRefresh.lastError ?? "" })));
    }
    if (state.scopeDraft) {
      parts.push(scopeEditor(state, report));
      return parts;
    }

    const { affected, fresh } = groupArtboards(report);
    if (report.scopingMode === "coarse" && report.totalArtboardCount > 1) parts.push(coarseCard(state));
    if (report.staleArtboardCount > 0 && report.livingEnabled) parts.push(summaryCard(state, report));
    if (affected.length > 0) {
      const head = make("div", "dc-impact-section");
      head.append(
        make("span", "", t("livingAffected", { count: String(affected.length) })),
        action("align-all", t("livingMarkAllAligned"), () => void controller.markAligned(), {
          className: "dc-btn dc-mini",
          disabled: state.busy !== null || alignBlocked(state) || !report.targetCommit,
          title: t(alignBlocked(state) ? "livingAlignBlocked" : "livingMarkAlignedHint"),
        }),
      );
      parts.push(head, ...affected.map((board) => boardCard(state, report, board)));
    } else {
      parts.push(make("p", "dc-impact-clear", t("livingAllAligned")));
    }
    if (fresh.length > 0) {
      const freshHasDetails = fresh.some((b) => b.filteredPaths.length > 0 || b.dirtyPaths.length > 0);
      if (affected.length === 0 && freshHasDetails && !expanded.has("fresh:user-closed")) {
        expanded.add("fresh");
      }
      const list = fold("fresh", t("livingFresh", { count: String(fresh.length) }), "dc-fold dc-impact-fresh");
      list.addEventListener("toggle", () => {
        if (!list.open) expanded.add("fresh:user-closed");
        else expanded.delete("fresh:user-closed");
      });
      for (const board of fresh) {
        const wrap = make("div", "dc-impact-fresh-item");
        wrap.dataset.artboard = board.artboardId;
        const row = make("button", "dc-impact-fresh-row");
        row.type = "button";
        row.dataset.key = `fresh:${board.artboardId}`;
        const notesCount = board.filteredPaths.length + board.dirtyPaths.length;
        row.append(
          make("span", "", board.title),
          ...(notesCount > 0 ? [make("span", "dc-impact-pill", t("livingFreshNotes", { count: String(notesCount) }))] : []),
          make("span", `dc-impact-kind dc-kind-${board.kind}`, t(board.kind === "html" ? "livingKindHtml" : "livingKindScreenshot")),
        );
        row.addEventListener("click", () => options.onFocusBoard(board.artboardId));
        wrap.append(row);
        if (board.filteredPaths.length > 0) {
          const filtered = fold(
            `fresh-filtered:${board.artboardId}`,
            t("livingFiltered", { count: String(board.filteredPaths.length) }),
          );
          filtered.append(...board.filteredPaths.map((entry) => fileRow(entry.path, t(`livingFiltered_${entry.reason}`))));
          wrap.append(filtered);
        }
        if (board.dirtyPaths.length > 0) {
          const dirty = fold(
            `fresh-dirty:${board.artboardId}`,
            t("livingDirty", { count: String(board.dirtyPaths.length) }),
          );
          dirty.append(...board.dirtyPaths.map((path) => fileRow(path)));
          wrap.append(dirty);
        }
        list.append(wrap);
      }
      parts.push(list);
    }
    return parts;
  }

  function renderFoot(state: LivingImpactState): HTMLElement[] {
    const report = state.report;
    if (!report?.hasLiving || !report.livingEnabled || state.scopeDraft) return [];
    const parts: HTMLElement[] = [];
    const refreshable = report.artboards.filter(isRefreshable);
    const block = refreshBlock(state);
    if (refreshable.length > 0 && block !== "pending") {
      const confirm = confirmBox(state, report, "refresh");
      if (confirm) parts.push(confirm);
      else {
        const selected = selectedForRefresh(state);
        parts.push(
          action("refresh", t("livingRefreshSelected", { count: String(selected.length) }), () => void controller.requestRefresh(), {
            className: "dc-btn dc-primary",
            icon: "sparkles",
            disabled: state.busy !== null || selected.length === 0 || block !== null,
          }),
        );
        parts.push(make("span", "dc-hint", block ? t(`livingRefreshBlocked_${block}`) : t("livingRefreshHint")));
      }
    }
    const shots = screenshotsToRecapture(state);
    if (shots.length > 1) {
      parts.push(
        action("recapture-all", t("livingRecaptureAll", { count: String(shots.length) }), () => void controller.sendRecapture(shots), {
          className: refreshable.length === 0 ? "dc-btn dc-primary" : "dc-btn dc-outline",
          icon: "send",
          disabled: state.busy !== null,
          title: recaptureHint(),
        }),
      );
      if (refreshable.length === 0) {
        parts.push(make("span", "dc-hint", t("livingRecaptureHint")));
      }
    }
    return parts;
  }

  function render(): void {
    const state = controller.getState();
    if (!state.open) {
      scroll.replaceChildren();
      foot.replaceChildren();
      expanded.clear();
      return;
    }
    const active = doc.activeElement as (HTMLElement & { selectionStart?: number; selectionEnd?: number }) | null;
    const activeKey = active && node.contains(active) ? active.dataset.key : undefined;
    const caret = activeKey?.startsWith("scope:") ? ([active!.selectionStart ?? 0, active!.selectionEnd ?? 0] as const) : null;
    const top = scroll.scrollTop;

    scroll.replaceChildren(...renderBody(state));
    const footer = renderFoot(state);
    foot.replaceChildren(...footer);
    foot.hidden = footer.length === 0;
    node.setAttribute("aria-busy", String(state.loading || state.busy !== null));
    scroll.scrollTop = top;

    if (activeKey) {
      const next = [...node.querySelectorAll<HTMLElement>("[data-key]")].find((entry) => entry.dataset.key === activeKey);
      next?.focus({ preventScroll: true });
      if (caret && next) (next as HTMLTextAreaElement).setSelectionRange(caret[0], caret[1]);
    }

    if (state.focusId && focusedSeq !== state.focusSeq) {
      const card = [...scroll.querySelectorAll<HTMLElement>("[data-artboard]")].find(
        (entry) => entry.dataset.artboard === state.focusId,
      );
      if (card) {
        focusedSeq = state.focusSeq;
        card.classList.add("dc-impact-focus");
        card.scrollIntoView({ block: "start" });
      }
    }
  }

  return { node, render };
}
