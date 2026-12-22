import type { PluginHostProps } from "@getpaseo/plugin/client";
import { Icon, TextInput } from "@getpaseo/plugin/client/ui";
import type { ReactNode } from "react";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import type { LivingArtboardImpact, LivingImpactReport } from "../shared/rpc";
import {
  alignBlocked,
  changedFiles,
  groupArtboards,
  isRefreshable,
  livingBar,
  livingBarText,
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
} from "./living-impact";

type Theme = PluginHostProps["theme"];
type Colors = Theme["colors"];

/** An "aligned" action the user can still take back. */
export interface LivingUndo {
  text: string;
  run(): void;
}

export interface LivingViewProps {
  state: LivingImpactState;
  controller: LivingImpactController;
  t: Translate;
  colors: Colors;
  fontSize?: Theme["fontSize"];
  syncBusy: boolean;
  undo: LivingUndo | null;
}

export interface LivingSheetProps extends LivingViewProps {
  expanded: ReadonlySet<string>;
  onToggle(key: string): void;
  onShowArtboard(artboardId: string): void;
  chatTarget: { title: string } | null;
  /** When true, omits the primary action footer so the host can pin LivingImpactSheetFooter outside the ScrollView. */
  hideFooter?: boolean;
}

export interface LivingSheetFooterProps extends LivingViewProps {
  chatTarget: { title: string } | null;
}

const INLINE_FILES = 3;
const TOUCH = 40;

// These views hold no state of their own; the canvas owns it, so a sheet that remounts loses nothing.

function sizes(fontSize: Theme["fontSize"]) {
  return { small: fontSize?.sm ?? 12, body: fontSize?.base ?? 14 };
}

function Button(props: {
  id: string;
  label: string;
  onPress(): void;
  colors: Colors;
  size: number;
  tone?: "primary" | "outline" | "plain";
  icon?: string;
  disabled?: boolean;
  grow?: boolean;
  hint?: string;
  expanded?: boolean;
}) {
  const { colors, tone = "outline", disabled = false } = props;
  const color = tone === "primary" ? colors.accentForeground : tone === "plain" ? colors.foregroundMuted : colors.foreground;
  return (
    <Pressable
      testID={`living-${props.id}`}
      accessibilityRole="button"
      accessibilityLabel={props.label}
      accessibilityHint={props.hint}
      accessibilityState={{ disabled, ...(props.expanded === undefined ? {} : { expanded: props.expanded }) }}
      disabled={disabled}
      onPress={props.onPress}
      style={({ pressed }) => ({
        minHeight: TOUCH,
        paddingHorizontal: tone === "plain" ? 6 : 12,
        borderRadius: 9,
        borderWidth: tone === "outline" ? 1 : 0,
        borderColor: colors.border,
        backgroundColor:
          tone === "primary" ? colors.accent : pressed ? colors.surface2 : tone === "outline" ? colors.surface0 : "transparent",
        opacity: disabled ? 0.45 : pressed ? 0.85 : 1,
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "center",
        gap: 6,
        ...(props.grow ? { flex: 1 } : {}),
      })}
    >
      {props.icon ? <Icon name={props.icon} size={14} color={color} /> : null}
      <Text numberOfLines={1} style={{ color, fontSize: props.size, fontWeight: tone === "primary" ? "600" : "500", flexShrink: 1 }}>
        {props.label}
      </Text>
    </Pressable>
  );
}

function Dot({ colors }: { colors: Colors }) {
  return <View style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: colors.statusWarning }} />;
}

/** One row under the artboard strip: what changed, and what to do about it. */
export function LivingBarView(props: LivingViewProps) {
  const { state, controller, t, colors, undo } = props;
  const { small } = sizes(props.fontSize);
  const bar = livingBar(state);
  const frame = {
    paddingLeft: 12,
    paddingRight: 8,
    paddingVertical: 4,
    backgroundColor: colors.surface1,
    borderBottomWidth: 1,
    borderColor: colors.border,
  };
  if (undo) return <UndoRow undo={undo} colors={colors} size={small} t={t} style={frame} />;
  if (!bar) return null;

  const busy = state.busy !== null || props.syncBusy;
  const actionable = bar.kind === "stale" || bar.kind === "unknown";
  const stacked = bar.kind === "ready" || bar.kind === "blocked";
  const actions = (
    <>
      {bar.kind === "ready" ? (
        <Button
          id="bar-apply"
          label={t("livingApplyCandidate")}
          tone="primary"
          disabled={busy}
          onPress={() => void controller.settleCandidate("apply")}
          colors={colors}
          size={small}
          grow
        />
      ) : null}
      {stacked ? (
        <Button
          id="bar-discard"
          label={t("livingDiscardCandidate")}
          disabled={busy}
          onPress={() => void controller.settleCandidate("discard")}
          colors={colors}
          size={small}
          grow
        />
      ) : null}
      <Button
        id="bar-view"
        label={t("livingViewImpact")}
        tone={actionable ? "primary" : "outline"}
        onPress={() => controller.open()}
        colors={colors}
        size={small}
        grow={stacked}
      />
      {actionable ? (
        <Button
          id="bar-align"
          label={bar.kind === "stale" && bar.count > 1 ? t("livingMarkAllAligned") : t("livingMarkAligned")}
          tone="plain"
          hint={t("livingMarkAlignedHint")}
          disabled={busy}
          onPress={() => void controller.markAligned()}
          colors={colors}
          size={small}
        />
      ) : null}
    </>
  );
  return (
    <View
      testID="living-bar"
      style={{ ...frame, ...(stacked ? { gap: 4, paddingVertical: 8 } : { flexDirection: "row", alignItems: "center", gap: 6 }) }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8, ...(stacked ? {} : { flex: 1 }) }}>
        {bar.kind === "running" ? <ActivityIndicator size="small" color={colors.accent} /> : <Dot colors={colors} />}
        <Text style={{ color: colors.foreground, fontSize: small, lineHeight: small * 1.45, flex: 1 }}>
          {bar.kind === "stale"
            ? t("livingBarMobile_stale", { count: String(bar.count), total: String(bar.total) })
            : livingBarText(bar, t)}
        </Text>
      </View>
      {stacked ? <View style={{ flexDirection: "row", gap: 8 }}>{actions}</View> : actions}
    </View>
  );
}

function UndoRow(props: { undo: LivingUndo; colors: Colors; size: number; t: Translate; style: object }) {
  return (
    <View testID="living-undo-row" style={{ ...props.style, flexDirection: "row", alignItems: "center", gap: 8 }}>
      <Icon name="Check" size={14} color={props.colors.statusSuccess} />
      <Text style={{ color: props.colors.foreground, fontSize: props.size, flex: 1 }}>{props.undo.text}</Text>
      <Button id="undo" label={props.t("undo")} onPress={props.undo.run} colors={props.colors} size={props.size} />
    </View>
  );
}

function Card({ colors, children, id, highlighted }: { colors: Colors; children: ReactNode; id?: string; highlighted?: boolean }) {
  return (
    <View
      testID={id}
      style={{
        padding: 11,
        gap: 7,
        borderRadius: 12,
        borderWidth: 1,
        borderColor: highlighted ? colors.foregroundMuted : colors.border,
        backgroundColor: highlighted ? colors.surface2 : colors.surface1,
      }}
    >
      {children}
    </View>
  );
}

function Pill({ label, color, colors, size }: { label: string; color?: string; colors: Colors; size: number }) {
  return (
    <View
      style={{
        paddingHorizontal: 7,
        paddingVertical: 2,
        borderRadius: 99,
        borderWidth: 1,
        borderColor: colors.border,
        backgroundColor: colors.surface0,
        flexDirection: "row",
        alignItems: "center",
        gap: 4,
      }}
    >
      {color ? <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: color }} /> : null}
      <Text style={{ color: colors.foregroundMuted, fontSize: size, fontWeight: "500" }}>{label}</Text>
    </View>
  );
}

/** The impact sheet. It offers everything the desktop panel does. */
export function LivingImpactSheet(props: LivingSheetProps) {
  const { state, controller, t, colors, undo } = props;
  const { small, body } = sizes(props.fontSize);
  const tiny = Math.max(10, small - 1);
  const report = state.report;
  const busy = state.busy !== null || props.syncBusy;

  const muted = (text: string) => (
    <Text style={{ color: colors.foregroundMuted, fontSize: small, lineHeight: small * 1.55 }}>{text}</Text>
  );
  const plain = (text: string) => (
    <Text style={{ color: colors.foreground, fontSize: body, lineHeight: body * 1.5 }}>{text}</Text>
  );
  const failure = (text: string) => (
    <Text accessibilityRole="alert" style={{ color: colors.statusDanger, fontSize: small, lineHeight: small * 1.5 }}>
      {text}
    </Text>
  );
  const working = (text: string) => (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 8, minHeight: TOUCH }}>
      <ActivityIndicator size="small" color={colors.accent} />
      <Text style={{ color: colors.foreground, fontSize: small, flex: 1 }}>{text}</Text>
    </View>
  );
  const button = (
    id: string,
    label: string,
    onPress: () => void,
    options: { tone?: "primary" | "outline" | "plain"; icon?: string; disabled?: boolean; grow?: boolean; hint?: string } = {},
  ) => <Button id={id} label={label} onPress={onPress} colors={colors} size={small} {...options} />;

  const fileRow = (path: string, tag?: string) => {
    const cut = path.lastIndexOf("/");
    return (
      <View key={path} style={{ paddingVertical: 2 }}>
        <Text style={{ color: colors.foreground, fontSize: small }}>
          {cut >= 0 ? path.slice(cut + 1) : path}
          {tag ? <Text style={{ color: colors.foregroundMuted }}>{`  ${tag}`}</Text> : null}
        </Text>
        {cut > 0 ? (
          <Text numberOfLines={1} ellipsizeMode="head" style={{ color: colors.foregroundMuted, fontSize: tiny }}>
            {path.slice(0, cut)}
          </Text>
        ) : null}
      </View>
    );
  };

  const fold = (key: string, label: string, rows: ReactNode[]) => {
    const open = props.expanded.has(key);
    return (
      <View key={key}>
        <Pressable
          testID={`living-fold-${key}`}
          accessibilityRole="button"
          accessibilityState={{ expanded: open }}
          onPress={() => props.onToggle(key)}
          style={{ minHeight: 34, flexDirection: "row", alignItems: "center", gap: 5 }}
        >
          <Icon name={open ? "ChevronDown" : "ChevronRight"} size={14} color={colors.foregroundMuted} />
          <Text style={{ color: colors.foregroundMuted, fontSize: small, flex: 1 }}>{label}</Text>
        </Pressable>
        {open ? <View style={{ paddingLeft: 19 }}>{rows}</View> : null}
      </View>
    );
  };

  const confirmBox = (current: LivingImpactReport, action: LivingModelAction) => {
    if (state.confirm?.action !== action) return null;
    const pulled = current.authState.source === "remote_pull" || current.authState.source === "remote_sync";
    const key = pulled ? `livingConfirmPulled_${action}` : `livingConfirmChanged_${action}`;
    return (
      <View
        testID="living-confirm"
        style={{ gap: 8, padding: 10, borderRadius: 10, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface2 }}
      >
        <Text style={{ color: colors.foreground, fontSize: small, fontWeight: "500", lineHeight: small * 1.55 }}>
          {t(key, {
            model: modelLabel(current.resolvedModelPreview),
            count: String(selectedForRefresh(state).length),
          })}
        </Text>
        <View style={{ flexDirection: "row", gap: 8 }}>
          {button("confirm-run", t("livingConfirmRun"), () => void controller.confirmModelRun(), {
            tone: "primary",
            disabled: busy || !state.confirm.anchors,
            grow: true,
          })}
          {button("confirm-cancel", t("cancel"), () => controller.cancelConfirm(), { grow: true })}
        </View>
      </View>
    );
  };

  const kindPill = (board: LivingArtboardImpact) => (
    <Pill label={t(board.kind === "html" ? "livingKindHtml" : "livingKindScreenshot")} colors={colors} size={tiny} />
  );

  const scopeEditor = (current: LivingImpactReport, draft: NonNullable<LivingImpactState["scopeDraft"]>) => {
    const field = (key: string, label: string, value: string, onChange: (text: string) => void, placeholder: string) => (
      <View key={key} style={{ gap: 5 }}>
        <Text style={{ color: colors.foreground, fontSize: small, fontWeight: "600" }}>{label}</Text>
        <TextInput
          testID={`living-scope-${key}`}
          accessibilityLabel={label}
          defaultValue={value}
          onChangeText={onChange}
          placeholder={placeholder}
          placeholderTextColor={colors.foregroundMuted}
          multiline
          autoCapitalize="none"
          autoCorrect={false}
          style={{
            minHeight: 44,
            padding: 10,
            borderRadius: 9,
            borderWidth: 1,
            borderColor: colors.border,
            backgroundColor: colors.surface0,
            color: colors.foreground,
            fontSize: small,
          }}
        />
      </View>
    );
    const scopeError = scopeErrorText(state, t);
    return (
      <Card colors={colors} id="living-scope-editor">
        <Text style={{ color: colors.foreground, fontSize: body, fontWeight: "600" }}>{t("livingScopeTitle")}</Text>
        {muted(t("livingScopeHint"))}
        {current.artboards.map((board) =>
          field(
            board.artboardId,
            board.title,
            draft.boards[board.artboardId] ?? "",
            (text) => controller.editScope({ artboardId: board.artboardId }, text),
            t("livingScopeBoardEmpty"),
          ),
        )}
        {field("shared", t("livingScopeShared"), draft.shared, (text) => controller.editScope("shared", text), t("livingScopeSharedEmpty"))}
        {scopeError ? failure(scopeError) : null}
        <View style={{ flexDirection: "row", gap: 8 }}>
          {button("scope-apply", t("livingScopeApply"), () => void controller.applyScopes(), {
            tone: "primary",
            disabled: busy,
            grow: true,
          })}
          {button("scope-cancel", t("livingScopeCancel"), () => controller.cancelScopes(), { grow: true })}
        </View>
      </Card>
    );
  };

  const summaryCard = (current: LivingImpactReport) => {
    const model = current.summary?.resolvedModel ?? current.summaryRun?.resolvedModel ?? current.resolvedModelPreview;
    const running = current.summaryRun?.status === "running" || state.busy === "summary";
    const failed = current.summaryRun?.status === "failed";
    const asking = state.confirm?.action === "summary";
    // Compact single-row bar when idle so affected artboard cards appear immediately on open.
    if (!running && !current.summary && !failed && !asking && !current.resolvedModelError) {
      return (
        <View
          testID="living-summary-card"
          style={{
            paddingHorizontal: 12,
            paddingVertical: 8,
            borderRadius: 12,
            borderWidth: 1,
            borderColor: colors.border,
            backgroundColor: colors.surface1,
            flexDirection: "row",
            alignItems: "center",
            gap: 8,
          }}
        >
          <Text style={{ color: colors.foreground, fontSize: small, fontWeight: "600" }}>{t("livingSummaryTitle")}</Text>
          {model ? <Pill label={modelLabel(model)} colors={colors} size={tiny} /> : null}
          <View style={{ flex: 1 }} />
          {button("summary", t("livingSummaryShortAction"), () => void controller.requestSummary(false), {
            icon: "Sparkles",
            disabled: busy,
          })}
        </View>
      );
    }
    return (
      <Card colors={colors} id="living-summary-card">
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <Text style={{ color: colors.foreground, fontSize: body, fontWeight: "600", flex: 1 }}>{t("livingSummaryTitle")}</Text>
          {model ? <Pill label={modelLabel(model)} colors={colors} size={tiny} /> : null}
        </View>
        {running
          ? working(t("livingSummaryRunning"))
          : current.summary
            ? plain(current.summary.overview)
            : failed
              ? failure(t("livingSummaryFailed", { error: current.summaryRun?.error ?? "" }))
              : muted(t("livingSummaryIntro"))}
        {current.resolvedModelError ? failure(t("livingModelUnavailable")) : null}
        {running || asking
          ? null
          : button(
              "summary",
              t(current.summary ? "livingSummaryAgain" : "livingSummaryAction"),
              () => void controller.requestSummary(Boolean(current.summary)),
              { icon: current.summary ? "RefreshCw" : "Sparkles", disabled: busy || Boolean(current.resolvedModelError) },
            )}
        {running ? null : confirmBox(current, "summary")}
      </Card>
    );
  };

  const boardCard = (current: LivingImpactReport, board: LivingArtboardImpact) => {
    const id = board.artboardId;
    const summary = summaryFor(current, id);
    const pending = current.pendingRefresh;
    const staged = Boolean(
      pending && (pending.status === "running" || pending.candidateReady) && pending.selectedArtboardIds.includes(id),
    );
    const files = changedFiles(board).map((path) =>
      fileRow(path, board.uiChangedPaths.includes(path) ? undefined : t("livingFileShared")),
    );
    const selectable = isRefreshable(board) && current.livingEnabled;
    const selected = !state.deselected.has(id);
    const blocked = alignBlocked(state, [id]);
    const sent = state.handedOff[id] === current.targetCommit;
    const levelColor = summary
      ? { high: colors.statusDanger, medium: colors.statusWarning, low: colors.statusSuccess, none: colors.foregroundMuted }[
          summary.visualImpact
        ]
      : undefined;
    return (
      <Card key={id} colors={colors} id={`living-board-${id}`} highlighted={state.focusId === id}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          {selectable ? (
            <Pressable
              testID={`living-check-${id}`}
              accessibilityRole="checkbox"
              accessibilityLabel={t("livingSelectBoard", { title: board.title })}
              accessibilityState={{ checked: selected, disabled: refreshBlock(state) !== null }}
              disabled={refreshBlock(state) !== null}
              hitSlop={10}
              onPress={() => controller.toggleSelected(id)}
              style={{
                width: 22,
                height: 22,
                borderRadius: 6,
                borderWidth: 1.5,
                borderColor: selected ? colors.accent : colors.foregroundMuted,
                backgroundColor: selected ? colors.accent : "transparent",
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              {selected ? <Icon name="Check" size={14} color={colors.accentForeground} /> : null}
            </Pressable>
          ) : null}
          <Pressable
            testID={`living-show-${id}`}
            accessibilityRole="button"
            accessibilityHint={t("livingShowOnCanvas")}
            onPress={() => props.onShowArtboard(id)}
            style={{ flex: 1, minHeight: 30, justifyContent: "center" }}
          >
            <Text numberOfLines={2} style={{ color: colors.foreground, fontSize: body, fontWeight: "600" }}>
              {board.title}
            </Text>
          </Pressable>
          {staged ? (
            <Pill
              label={t(pending!.status === "running" ? "livingBoardRefreshing" : "livingBoardStaged")}
              colors={colors}
              size={tiny}
            />
          ) : null}
          {summary ? <Pill label={t(`livingImpact_${summary.visualImpact}`)} color={levelColor} colors={colors} size={tiny} /> : null}
          {kindPill(board)}
        </View>
        {summary ? (
          <View style={{ gap: 4 }}>
            {plain(summary.headline)}
            {summary.bullets.map((bullet, index) => (
              <View key={index} style={{ flexDirection: "row", gap: 6 }}>
                <Text style={{ color: colors.foregroundMuted, fontSize: small }}>•</Text>
                <View style={{ flex: 1 }}>{muted(bullet)}</View>
              </View>
            ))}
          </View>
        ) : null}
        {board.status === "unknown" ? muted(t(`livingUnknown_${unknownReason(board)}`)) : null}
        {board.status === "unknown" ? null : summary ? (
          fold(`files:${id}`, t("livingFilesChanged", { count: String(files.length) }), files)
        ) : (
          <View>
            {files.slice(0, INLINE_FILES)}
            {files.length > INLINE_FILES
              ? fold(`files:${id}`, t("livingFilesMore", { count: String(files.length - INLINE_FILES) }), files.slice(INLINE_FILES))
              : null}
          </View>
        )}
        {board.filteredPaths.length > 0
          ? fold(
              `filtered:${id}`,
              t("livingFiltered", { count: String(board.filteredPaths.length) }),
              board.filteredPaths.map((entry) => fileRow(entry.path, t(`livingFiltered_${entry.reason}`))),
            )
          : null}
        {board.dirtyPaths.length > 0
          ? fold(
              `dirty:${id}`,
              t("livingDirty", { count: String(board.dirtyPaths.length) }),
              board.dirtyPaths.map((path) => fileRow(path)),
            )
          : null}
        {sent ? muted(t("livingRecaptureSent")) : null}
        {blocked ? muted(t("livingAlignBlocked")) : null}
        {board.kind === "screenshot" && board.status === "stale"
          ? button(
              `recapture-${id}`,
              t(sent ? "livingRecaptureAgain" : "livingRecapture"),
              () => void controller.sendRecapture([id]),
              { icon: "Send", disabled: busy, hint: recaptureHint },
            )
          : null}
        <View style={{ flexDirection: "row", gap: 8, justifyContent: "space-between" }}>
          {button(`align-${id}`, t("livingMarkAligned"), () => void controller.markAligned([id]), {
            icon: "Check",
            disabled: busy || blocked || !current.targetCommit,
            hint: t("livingMarkAlignedHint"),
          })}
          {button(
            `kind-${id}`,
            t(board.kind === "html" ? "livingKindToScreenshot" : "livingKindToHtml"),
            () => void controller.setKind(id, board.kind === "html" ? "screenshot" : "html"),
            {
              tone: "plain",
              disabled: busy || blocked,
              hint: t(board.kind === "html" ? "livingKindToScreenshotHint" : "livingKindToHtmlHint"),
            },
          )}
        </View>
      </Card>
    );
  };

  const recaptureHint = props.chatTarget
    ? t("livingRecaptureTo", { agent: props.chatTarget.title })
    : t("livingRecaptureNew");

  if (!report) {
    return (
      <View style={{ gap: 12 }}>
        {state.error ? failure(state.error) : working(t("livingChecking"))}
        {state.error ? button("retry", t("livingRetry"), () => void controller.load(), { icon: "RefreshCw" }) : null}
      </View>
    );
  }
  if (!report.hasLiving) return muted(t("livingNotTracked"));

  const bar = livingBar(state);
  const { affected, fresh } = groupArtboards(report);
  const ordered = [...affected].sort((a, b) => Number(b.artboardId === state.focusId) - Number(a.artboardId === state.focusId));
  const shots = screenshotsToRecapture(state);
  const block = refreshBlock(state);
  const selected = selectedForRefresh(state);
  const canRefresh = report.livingEnabled && report.artboards.some(isRefreshable) && block !== "pending";

  return (
    <View testID="living-sheet" style={{ gap: 11 }}>
      {undo ? <UndoRow undo={undo} colors={colors} size={small} t={t} style={{}} /> : null}
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <View style={{ flex: 1 }}>
          <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: small, fontWeight: "600" }}>
            {`${report.targetSource === "origin" ? `origin/${report.sourceBranch ?? ""}` : "HEAD"} · ${shortCommit(report.targetCommit)}`}
          </Text>
          <Text style={{ color: colors.foregroundMuted, fontSize: tiny }}>
            {t(
              report.targetSource === "origin"
                ? report.originFetched
                  ? "livingTargetFetchedHint"
                  : "livingTargetOriginHint"
                : "livingTargetHeadHint",
            )}
          </Text>
        </View>
        {button("fetch", t(state.fetching ? "livingFetching" : "livingFetch"), () => void controller.load({ fetchOrigin: true }), {
          icon: "RefreshCw",
          disabled: state.fetching || !report.sourceBranch,
        })}
      </View>
      {state.fetchFailed ? (
        <Text testID="living-fetch-failed" style={{ color: colors.statusWarning, fontSize: small, lineHeight: small * 1.5 }}>
          {t("livingFetchFailed")}
        </Text>
      ) : null}
      {state.error ? failure(t("error", { error: state.error })) : null}
      {report.pendingRefresh?.status === "failed"
        ? failure(t("livingRefreshFailed", { error: report.pendingRefresh.lastError ?? "" }))
        : null}
      {bar?.kind === "running" ? working(livingBarText(bar, t)) : null}
      {!props.hideFooter && (bar?.kind === "ready" || bar?.kind === "blocked") ? (
        <Card colors={colors} id="living-candidate">
          {plain(livingBarText(bar, t))}
          <View style={{ flexDirection: "row", gap: 8 }}>
            {bar.kind === "ready"
              ? button("apply", t("livingApplyCandidate"), () => void controller.settleCandidate("apply"), {
                  tone: "primary",
                  disabled: busy,
                  grow: true,
                })
              : null}
            {button("discard", t("livingDiscardCandidate"), () => void controller.settleCandidate("discard"), {
              disabled: busy,
              grow: true,
            })}
          </View>
        </Card>
      ) : null}

      {state.scopeDraft ? (
        scopeEditor(report, state.scopeDraft)
      ) : (
        <>
          {report.scopingMode === "coarse" && report.totalArtboardCount > 1 ? (
            <Card colors={colors} id="living-coarse">
              {muted(t("livingCoarseBody"))}
              {button(
                "split",
                t(state.busy === "suggest" ? "livingCoarseWorking" : "livingCoarseAction"),
                () => void controller.suggestScopes(),
                { icon: "Layers", disabled: busy },
              )}
            </Card>
          ) : null}
          {report.staleArtboardCount > 0 && report.livingEnabled ? summaryCard(report) : null}
          {affected.length > 0 ? (
            <View style={{ flexDirection: "row", alignItems: "center" }}>
              <Text style={{ color: colors.foreground, fontSize: small, fontWeight: "600", flex: 1 }}>
                {t("livingAffected", { count: String(affected.length) })}
              </Text>
              {button("align-all", t("livingMarkAllAligned"), () => void controller.markAligned(), {
                tone: "plain",
                disabled: busy || alignBlocked(state) || !report.targetCommit,
                hint: t("livingMarkAlignedHint"),
              })}
            </View>
          ) : (
            muted(t("livingAllAligned"))
          )}
          {ordered.map((board) => boardCard(report, board))}
          {!props.hideFooter && canRefresh ? (
            <View style={{ gap: 6, paddingTop: 4 }}>
              {confirmBox(report, "refresh") ??
                button("refresh", t("livingRefreshSelected", { count: String(selected.length) }), () => void controller.requestRefresh(), {
                  tone: "primary",
                  icon: "Sparkles",
                  disabled: busy || selected.length === 0 || block !== null,
                })}
              {muted(block ? t(`livingRefreshBlocked_${block}`) : t("livingRefreshHint"))}
            </View>
          ) : null}
          {shots.length > 1 && (!props.hideFooter || canRefresh) ? (
            <View style={{ gap: 6, paddingTop: canRefresh ? 0 : 4 }}>
              {button("recapture-all", t("livingRecaptureAll", { count: String(shots.length) }), () => void controller.sendRecapture(shots), {
                tone: canRefresh ? "outline" : "primary",
                icon: "Send",
                disabled: busy,
                hint: recaptureHint,
              })}
              {!canRefresh ? muted(t("livingRecaptureHint")) : null}
            </View>
          ) : null}
          {fresh.length > 0
            ? fold(
                "fresh",
                t("livingFresh", { count: String(fresh.length) }),
                fresh.map((board) => {
                  const notesCount = board.filteredPaths.length + board.dirtyPaths.length;
                  return (
                    <View key={board.artboardId} style={{ paddingBottom: notesCount > 0 ? 4 : 0 }}>
                      <Pressable
                        accessibilityRole="button"
                        onPress={() => props.onShowArtboard(board.artboardId)}
                        style={{ minHeight: TOUCH, flexDirection: "row", alignItems: "center", gap: 8 }}
                      >
                        <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: small, flex: 1 }}>
                          {board.title}
                        </Text>
                        {notesCount > 0 ? (
                          <Pill label={t("livingFreshNotes", { count: String(notesCount) })} colors={colors} size={tiny} />
                        ) : null}
                        {kindPill(board)}
                      </Pressable>
                      {board.filteredPaths.length > 0
                        ? fold(
                            `fresh-filtered:${board.artboardId}`,
                            t("livingFiltered", { count: String(board.filteredPaths.length) }),
                            board.filteredPaths.map((entry) => fileRow(entry.path, t(`livingFiltered_${entry.reason}`))),
                          )
                        : null}
                      {board.dirtyPaths.length > 0
                        ? fold(
                            `fresh-dirty:${board.artboardId}`,
                            t("livingDirty", { count: String(board.dirtyPaths.length) }),
                            board.dirtyPaths.map((path) => fileRow(path)),
                          )
                        : null}
                    </View>
                  );
                }),
              )
            : null}
        </>
      )}
    </View>
  );
}

/** Pinned primary footer for the mobile impact bottom sheet so the main CTA is immediately visible on open. */
export function LivingImpactSheetFooter(props: LivingSheetFooterProps) {
  const { state, controller, t, colors } = props;
  const { small, body } = sizes(props.fontSize);
  const report = state.report;
  if (!report || !report.hasLiving || state.scopeDraft) return null;

  const busy = state.busy !== null || props.syncBusy;
  const bar = livingBar(state);
  const shots = screenshotsToRecapture(state);
  const block = refreshBlock(state);
  const selected = selectedForRefresh(state);
  const canRefresh = report.livingEnabled && report.artboards.some(isRefreshable) && block !== "pending";
  const recaptureHint = props.chatTarget
    ? t("livingRecaptureTo", { agent: props.chatTarget.title })
    : t("livingRecaptureNew");

  const showCandidate = bar?.kind === "ready" || bar?.kind === "blocked";
  const showRecapturePrimary = !showCandidate && !canRefresh && shots.length > 1;
  if (!showCandidate && !canRefresh && !showRecapturePrimary) return null;

  const pulled = report.authState.source === "remote_pull" || report.authState.source === "remote_sync";
  const refreshConfirmKey = pulled ? "livingConfirmPulled_refresh" : "livingConfirmChanged_refresh";

  return (
    <View
      testID="living-sheet-footer"
      style={{
        paddingHorizontal: 18,
        paddingTop: 10,
        paddingBottom: 12,
        gap: 6,
        borderTopWidth: 1,
        borderColor: colors.border,
        backgroundColor: colors.surface0,
      }}
    >
      {showCandidate && bar ? (
        <>
          <Text style={{ color: colors.foreground, fontSize: body, lineHeight: body * 1.45 }}>
            {livingBarText(bar, t)}
          </Text>
          <View style={{ flexDirection: "row", gap: 8 }}>
            {bar.kind === "ready" ? (
              <Button
                id="apply"
                label={t("livingApplyCandidate")}
                tone="primary"
                disabled={busy}
                grow
                onPress={() => void controller.settleCandidate("apply")}
                colors={colors}
                size={small}
              />
            ) : null}
            <Button
              id="discard"
              label={t("livingDiscardCandidate")}
              disabled={busy}
              grow
              onPress={() => void controller.settleCandidate("discard")}
              colors={colors}
              size={small}
            />
          </View>
        </>
      ) : canRefresh ? (
        state.confirm?.action === "refresh" ? (
          <View
            testID="living-confirm"
            style={{
              gap: 8,
              padding: 10,
              borderRadius: 10,
              borderWidth: 1,
              borderColor: colors.border,
              backgroundColor: colors.surface2,
            }}
          >
            <Text style={{ color: colors.foreground, fontSize: small, fontWeight: "500", lineHeight: small * 1.5 }}>
              {t(refreshConfirmKey, {
                model: modelLabel(report.resolvedModelPreview),
                count: String(selected.length),
              })}
            </Text>
            <View style={{ flexDirection: "row", gap: 8 }}>
              <Button
                id="confirm-run"
                label={t("livingConfirmRun")}
                tone="primary"
                disabled={busy || !state.confirm.anchors}
                grow
                onPress={() => void controller.confirmModelRun()}
                colors={colors}
                size={small}
              />
              <Button
                id="confirm-cancel"
                label={t("cancel")}
                grow
                onPress={() => controller.cancelConfirm()}
                colors={colors}
                size={small}
              />
            </View>
          </View>
        ) : (
          <>
            <Button
              id="refresh"
              label={t("livingRefreshSelected", { count: String(selected.length) })}
              tone="primary"
              icon="Sparkles"
              disabled={busy || selected.length === 0 || block !== null}
              onPress={() => void controller.requestRefresh()}
              colors={colors}
              size={small}
            />
            <Text style={{ color: colors.foregroundMuted, fontSize: Math.max(11, small - 1), textAlign: "center" }}>
              {block ? t(`livingRefreshBlocked_${block}`) : t("livingRefreshHint")}
            </Text>
          </>
        )
      ) : (
        <>
          <Button
            id="recapture-all"
            label={t("livingRecaptureAll", { count: String(shots.length) })}
            tone="primary"
            icon="Send"
            disabled={busy}
            hint={recaptureHint}
            onPress={() => void controller.sendRecapture(shots)}
            colors={colors}
            size={small}
          />
          <Text style={{ color: colors.foregroundMuted, fontSize: Math.max(11, small - 1), textAlign: "center" }}>
            {t("livingRecaptureHint")}
          </Text>
        </>
      )}
    </View>
  );
}
