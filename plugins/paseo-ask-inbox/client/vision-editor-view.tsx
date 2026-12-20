import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, Loading, Markdown, ScrollView, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  splitVisionDisplaySections,
  type OverviewProject,
  type VisionPrStatus,
} from "../shared/project-overview";
import {
  readOverviewVisionOnHost,
  saveOverviewVisionOnHost,
} from "./rpc-bridge";
import { accentTextColor, typeScale } from "./theme";

interface LoadedVision {
  readonly projectKey: string;
  readonly projectLabel: string;
  readonly editMode: "direct" | "bot-pr" | "readonly";
  readonly canWrite: boolean;
  readonly writeBlockedReason?: string;
  readonly sectionHeading?: string;
  readonly content: string;
  readonly fullRevision: string;
  readonly sectionRevision?: string;
  readonly baseCommitSha?: string;
  readonly baseBlobSha?: string;
  readonly targetBranch?: string;
  readonly localCheckoutDirty?: boolean;
  readonly lastModifiedMs: number;
  readonly prStatus?: VisionPrStatus;
}

export interface ProjectVisionDraft {
  readonly content: string;
  readonly baseContent: string;
  readonly baseFullRevision: string;
  readonly baseSectionRevision?: string;
  readonly baseCommitSha?: string;
  readonly baseBlobSha?: string;
  readonly version: number;
}

export interface VisionConflictState {
  readonly projectKey: string;
  readonly message: string;
  readonly currentContent: string;
  readonly fullRevision?: string;
  readonly sectionRevision?: string;
  readonly baseCommitSha?: string;
  readonly baseBlobSha?: string;
}

function hasVisionBaseDrift(
  draft: ProjectVisionDraft,
  loaded: Pick<LoadedVision, "editMode" | "fullRevision" | "sectionRevision" | "baseCommitSha" | "baseBlobSha">,
): boolean {
  if (loaded.editMode === "bot-pr") {
    return (
      draft.baseFullRevision !== loaded.fullRevision ||
      draft.baseCommitSha !== loaded.baseCommitSha ||
      draft.baseBlobSha !== loaded.baseBlobSha
    );
  }
  if (draft.baseSectionRevision || loaded.sectionRevision) {
    return draft.baseSectionRevision !== loaded.sectionRevision;
  }
  return draft.baseFullRevision !== loaded.fullRevision;
}

/** Reconciles a freshly loaded Vision snapshot with a preserved per-project draft without silent rebasing. */
export function reconcileVisionLoadWithDraft(
  loaded: Pick<
    LoadedVision,
    "projectKey" | "editMode" | "content" | "fullRevision" | "sectionRevision" | "baseCommitSha" | "baseBlobSha"
  >,
  preservedDraft: ProjectVisionDraft | undefined,
): { readonly draft: string; readonly conflict: VisionConflictState | null } {
  if (!preservedDraft) {
    return { draft: loaded.content, conflict: null };
  }
  if (hasVisionBaseDrift(preservedDraft, loaded)) {
    return {
      draft: preservedDraft.content,
      conflict: {
        projectKey: loaded.projectKey,
        message: "离开期间文档已被外部更新，请先核对最新版本后再保存",
        currentContent: loaded.content,
        fullRevision: loaded.fullRevision,
        sectionRevision: loaded.sectionRevision,
        baseCommitSha: loaded.baseCommitSha,
        baseBlobSha: loaded.baseBlobSha,
      },
    };
  }
  return { draft: preservedDraft.content, conflict: null };
}

/** Builds a save payload strictly anchored to the draft's originating base revisions. */
export function buildVisionSaveRequest(params: {
  readonly activeLoaded: Pick<
    LoadedVision,
    "projectKey" | "fullRevision" | "sectionRevision" | "baseCommitSha" | "baseBlobSha"
  >;
  readonly preservedDraft: ProjectVisionDraft | undefined;
  readonly draft: string;
  readonly prSummary: string;
  readonly force: boolean;
}) {
  const expectedFullRevision =
    params.preservedDraft?.baseFullRevision ?? params.activeLoaded.fullRevision;
  const expectedSectionRevision =
    params.preservedDraft?.baseSectionRevision ?? params.activeLoaded.sectionRevision;
  const baseCommitSha = params.preservedDraft?.baseCommitSha ?? params.activeLoaded.baseCommitSha;
  const baseBlobSha = params.preservedDraft?.baseBlobSha ?? params.activeLoaded.baseBlobSha;
  return {
    projectKey: params.activeLoaded.projectKey,
    content: params.draft,
    expectedFullRevision,
    ...(expectedSectionRevision ? { expectedSectionRevision } : {}),
    ...(baseCommitSha ? { baseCommitSha } : {}),
    ...(baseBlobSha ? { baseBlobSha } : {}),
    ...(params.prSummary.trim() ? { summary: params.prSummary.trim() } : {}),
    ...(params.force ? { force: true } : {}),
  };
}

/** Updates or clears the saved project's draft cache only when no newer edits arrived during save. */
export function reconcileVisionDraftAfterSave(params: {
  readonly draftsByProject: Record<string, ProjectVisionDraft>;
  readonly targetProjectKey: string;
  readonly submittedDraft: string;
  readonly submittedVersion: number;
  readonly status: "saved" | "pr-dispatched";
  readonly fullRevision?: string;
  readonly sectionRevision?: string;
}): boolean {
  const current = params.draftsByProject[params.targetProjectKey];
  if (!current || current.version === params.submittedVersion) {
    delete params.draftsByProject[params.targetProjectKey];
    return true;
  }
  if (params.status === "saved") {
    params.draftsByProject[params.targetProjectKey] = {
      ...current,
      baseContent: params.submittedDraft,
      baseFullRevision: params.fullRevision ?? current.baseFullRevision,
      baseSectionRevision: params.sectionRevision ?? current.baseSectionRevision,
    };
  }
  return false;
}

function formatPrStatusLabel(status: VisionPrStatus): string {
  switch (status.state) {
    case "pending-send":
      return "PR 提案准备发送";
    case "waiting-pr":
      return `已交 ${status.botName ?? "Manager"}，等待建 PR`;
    case "delivery-unknown":
      return "PR 交办状态待确认";
    case "pr-open":
      return status.prNumber ? `PR #${status.prNumber} 待审` : "PR 待审";
    case "merged":
      return status.prNumber ? `PR #${status.prNumber} 已合并` : "已合并";
    case "closed":
      return status.prNumber ? `PR #${status.prNumber} 已关闭` : "已关闭";
    case "failed":
      return status.error ? `PR 交办失败：${status.error}` : "PR 交办失败";
  }
}

function editModeAuthoritySubtitle(mode: "direct" | "bot-pr" | "readonly" | undefined): string {
  if (mode === "bot-pr") return "团队仓 · 经 Manager 提 PR";
  if (mode === "readonly") return "只读参考";
  return "Obsidian 双向同步";
}

export function VisionEditorView({
  theme,
  compact,
  projects,
  initialProjectKey,
  readHostId,
  writeHostId,
  onBack,
  onSaved,
}: {
  readonly theme: PluginTheme;
  readonly compact: boolean;
  readonly projects: readonly OverviewProject[];
  readonly initialProjectKey: string;
  readonly readHostId: string;
  readonly writeHostId: string | null;
  readonly onBack: () => void;
  readonly onSaved: () => void;
}) {
  const colors = theme.colors;
  const accentText = accentTextColor(theme);
  const type = typeScale(theme, compact);
  const toast = useToast();

  const visionProjects = useMemo(
    () => projects.filter((p) => p.hasVision),
    [projects],
  );
  const [selectedKey, setSelectedKey] = useState(
    () => visionProjects.find((p) => p.key === initialProjectKey)?.key ?? visionProjects[0]?.key ?? initialProjectKey,
  );
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loaded, setLoaded] = useState<LoadedVision | null>(null);
  const [draft, setDraft] = useState("");
  const [prSummary, setPrSummary] = useState("");
  const [editorMode, setEditorMode] = useState<"sections" | "raw">("sections");
  const [editingSectionId, setEditingSectionId] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const loadSeqRef = useRef(0);
  const draftVersionRef = useRef(0);
  const inFlightSaveProjectRef = useRef<string | null>(null);
  const selectedKeyRef = useRef(selectedKey);
  selectedKeyRef.current = selectedKey;
  const draftsByProjectRef = useRef<Record<string, ProjectVisionDraft>>({});
  const [conflictState, setConflictState] = useState<VisionConflictState | null>(null);

  const updateDraftForSelected = useCallback(
    (nextText: string, baseLoaded?: LoadedVision | null) => {
      setDraft(nextText);
      const existing = draftsByProjectRef.current[selectedKey];
      const baseContent = existing?.baseContent ?? baseLoaded?.content;
      const baseFullRevision = existing?.baseFullRevision ?? baseLoaded?.fullRevision ?? "";
      const baseSectionRevision = existing?.baseSectionRevision ?? baseLoaded?.sectionRevision;
      const baseCommitSha = existing?.baseCommitSha ?? baseLoaded?.baseCommitSha;
      const baseBlobSha = existing?.baseBlobSha ?? baseLoaded?.baseBlobSha;
      const drifted =
        Boolean(existing && baseLoaded && hasVisionBaseDrift(existing, baseLoaded));
      const saveInFlight = inFlightSaveProjectRef.current === selectedKey;

      // Never delete the draft while a save for this project is in flight; editing back to old base is a newer edit!
      if (baseContent !== undefined && nextText === baseContent && !drifted && !saveInFlight) {
        delete draftsByProjectRef.current[selectedKey];
        return;
      }
      draftVersionRef.current += 1;
      draftsByProjectRef.current[selectedKey] = {
        content: nextText,
        baseContent: baseContent ?? "",
        baseFullRevision,
        baseSectionRevision,
        baseCommitSha,
        baseBlobSha,
        version: draftVersionRef.current,
      };
    },
    [selectedKey],
  );

  const loadVision = useCallback(
    async (projectKey: string) => {
      const seq = ++loadSeqRef.current;
      setLoading(true);
      setLoadError(null);
      setConflictState(null);
      setEditingSectionId(null);
      try {
        const res = await readOverviewVisionOnHost(readHostId, projectKey);
        // H13: Discard stale responses if user switched projects or host changed while in flight.
        if (seq !== loadSeqRef.current) return;
        if (!res.ok) {
          setLoaded(null);
          setDraft(draftsByProjectRef.current[projectKey]?.content ?? "");
          setLoadError(res.error ?? "暂时无法读取该项目的 Vision 文档");
          return;
        }
        const nextLoaded: LoadedVision = {
          projectKey: res.projectKey,
          projectLabel: res.projectLabel,
          editMode: res.editMode,
          canWrite: res.canWrite && Boolean(writeHostId),
          writeBlockedReason: res.writeBlockedReason,
          sectionHeading: res.sectionHeading,
          content: res.content,
          fullRevision: res.fullRevision,
          sectionRevision: res.sectionRevision,
          baseCommitSha: res.baseCommitSha,
          baseBlobSha: res.baseBlobSha,
          targetBranch: res.targetBranch,
          localCheckoutDirty: res.localCheckoutDirty,
          lastModifiedMs: res.lastModifiedMs,
          prStatus: res.prStatus,
        };
        setLoaded(nextLoaded);
        // Preserve unsaved local draft with its original base revision; surface conflict if remote drifted.
        const reconciled = reconcileVisionLoadWithDraft(
          nextLoaded,
          draftsByProjectRef.current[projectKey],
        );
        setDraft(reconciled.draft);
        setConflictState(reconciled.conflict);
        setPrSummary("");
      } catch (err) {
        if (seq !== loadSeqRef.current) return;
        setLoaded(null);
        setLoadError(err instanceof Error ? err.message : "读取 Vision 失败");
      } finally {
        if (seq === loadSeqRef.current) {
          setLoading(false);
        }
      }
    },
    [readHostId, writeHostId],
  );

  useEffect(() => {
    void loadVision(selectedKey);
  }, [selectedKey, loadVision]);

  const sections = useMemo(() => splitVisionDisplaySections(draft), [draft]);
  // H13: Bind loaded state strictly to the currently selected projectKey.
  const activeLoaded = loaded && loaded.projectKey === selectedKey ? loaded : null;
  const isDirty = activeLoaded !== null && draft !== activeLoaded.content;
  const canEdit = Boolean(activeLoaded?.canWrite && writeHostId);

  const handleSectionChange = (sectionId: string, nextRaw: string) => {
    const target = sections.find((s) => s.id === sectionId);
    if (!target) return;
    const rebuilt = `${draft.slice(0, target.startOffset)}${nextRaw}${draft.slice(target.endOffset)}`;
    updateDraftForSelected(rebuilt, activeLoaded);
  };

  const handleSave = async (force = false) => {
    if (!activeLoaded || !writeHostId || saving) return;
    const targetProjectKey = activeLoaded.projectKey;
    const submittedDraft = draft;
    const preservedDraft = draftsByProjectRef.current[targetProjectKey];
    const submittedVersion = preservedDraft?.version ?? draftVersionRef.current;
    inFlightSaveProjectRef.current = targetProjectKey;
    setSaving(true);
    setConflictState(null);
    try {
      const res = await saveOverviewVisionOnHost(
        writeHostId,
        buildVisionSaveRequest({
          activeLoaded,
          preservedDraft,
          draft: submittedDraft,
          prSummary,
          force,
        }),
      );

      if (res.status === "saved") {
        const cleared = reconcileVisionDraftAfterSave({
          draftsByProject: draftsByProjectRef.current,
          targetProjectKey,
          submittedDraft,
          submittedVersion,
          status: "saved",
          fullRevision: res.fullRevision,
          sectionRevision: res.sectionRevision,
        });
        setLoaded((prev) =>
          prev && prev.projectKey === targetProjectKey
            ? {
                ...prev,
                content: submittedDraft,
                fullRevision: res.fullRevision ?? prev.fullRevision,
                sectionRevision: res.sectionRevision ?? prev.sectionRevision,
              }
            : prev,
        );
        if (selectedKeyRef.current === targetProjectKey && cleared) {
          setEditingSectionId(null);
        }
        toast.show("Vision 已保存并同步至 Obsidian", { variant: "success" });
        onSaved();
        return;
      }

      if (res.status === "pr-dispatched") {
        const cleared = reconcileVisionDraftAfterSave({
          draftsByProject: draftsByProjectRef.current,
          targetProjectKey,
          submittedDraft,
          submittedVersion,
          status: "pr-dispatched",
        });
        setLoaded((prev) =>
          prev && prev.projectKey === targetProjectKey
            ? {
                ...prev,
                prStatus: res.prStatus ?? prev.prStatus,
              }
            : prev,
        );
        if (selectedKeyRef.current === targetProjectKey && cleared) {
          setEditingSectionId(null);
          setPrSummary("");
        }
        toast.show("已交给归属 Manager 按团队仓规则创建合规 PR", { variant: "success" });
        onSaved();
        return;
      }

      if (res.status === "delivery-unknown") {
        setLoaded((prev) =>
          prev && prev.projectKey === targetProjectKey
            ? { ...prev, prStatus: res.prStatus ?? prev.prStatus }
            : prev,
        );
        toast.show(res.error ?? "PR 交办状态不明，请先对账确认", { variant: "error" });
        return;
      }

      if (res.status === "conflict") {
        if (selectedKeyRef.current === targetProjectKey) {
          setConflictState({
            projectKey: targetProjectKey,
            message: res.error ?? "文档已被外部修改，请先核对最新版本",
            currentContent: res.currentContent ?? "",
            fullRevision: res.fullRevision,
            sectionRevision: res.sectionRevision,
            baseCommitSha: res.baseCommitSha,
            baseBlobSha: res.baseBlobSha,
          });
        }
        return;
      }

      toast.show(res.error ?? "保存失败，请重试", { variant: "error" });
    } catch (err) {
      toast.show(err instanceof Error ? err.message : "保存失败", { variant: "error" });
    } finally {
      if (inFlightSaveProjectRef.current === targetProjectKey) {
        inFlightSaveProjectRef.current = null;
      }
      setSaving(false);
    }
  };

  const handleLoadConflictLatest = () => {
    if (!conflictState || conflictState.projectKey !== selectedKey) return;
    delete draftsByProjectRef.current[selectedKey];
    setLoaded((prev) =>
      prev && prev.projectKey === selectedKey
        ? {
            ...prev,
            content: conflictState.currentContent,
            fullRevision: conflictState.fullRevision ?? prev.fullRevision,
            sectionRevision: conflictState.sectionRevision ?? prev.sectionRevision,
            baseCommitSha: conflictState.baseCommitSha ?? prev.baseCommitSha,
            baseBlobSha: conflictState.baseBlobSha ?? prev.baseBlobSha,
          }
        : prev,
    );
    setDraft(conflictState.currentContent);
    setConflictState(null);
    setEditingSectionId(null);
  };

  const activeProject = projects.find((p) => p.key === selectedKey);
  const prStatus = loaded?.prStatus ?? activeProject?.visionPrStatus;

  const renderLeftRail = () => (
    <View
      style={{
        width: 244,
        borderRightWidth: 1,
        borderRightColor: colors.border,
        backgroundColor: colors.surface1,
        paddingHorizontal: 14,
        paddingVertical: 16,
        gap: 18,
      }}
    >
      <Pressable
        accessibilityRole="button"
        testID="vision-back-button"
        onPress={onBack}
        style={({ pressed }) => ({
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
          paddingVertical: 6,
          paddingHorizontal: 8,
          borderRadius: 8,
          backgroundColor: pressed ? colors.surface2 : "transparent",
        })}
      >
        <Icon name="ArrowLeft" size={14} color={colors.foregroundMuted} />
        <Text style={{ color: colors.foregroundMuted, fontSize: type.sm, fontWeight: "500" }}>
          返回项目总览
        </Text>
      </Pressable>

      <View style={{ gap: 6 }}>
        <Text
          style={{
            color: colors.foregroundMuted,
            fontSize: type.badge,
            fontWeight: "600",
            paddingHorizontal: 8,
          }}
        >
          项目 VISION
        </Text>
        {visionProjects.map((proj) => {
          const active = proj.key === selectedKey;
          return (
            <Pressable
              key={proj.key}
              accessibilityRole="button"
              accessibilityState={{ selected: active }}
              testID={`vision-rail-${proj.key}`}
              onPress={() => setSelectedKey(proj.key)}
              style={({ pressed }) => ({
                paddingHorizontal: 10,
                paddingVertical: 8,
                borderRadius: 8,
                borderLeftWidth: 2,
                borderLeftColor: active ? accentText : "transparent",
                backgroundColor: active
                  ? colors.surface2
                  : pressed
                    ? colors.surface2
                    : "transparent",
                gap: 2,
              })}
            >
              <Text
                numberOfLines={1}
                style={{
                  color: active ? colors.foreground : colors.foregroundMuted,
                  fontSize: type.sm,
                  fontWeight: active ? "600" : "500",
                }}
              >
                {proj.label}
              </Text>
              <Text
                numberOfLines={1}
                style={{ color: colors.foregroundMuted, fontSize: type.badge }}
              >
                {editModeAuthoritySubtitle(proj.visionEditMode)}
              </Text>
            </Pressable>
          );
        })}
      </View>

      {sections.length > 1 ? (
        <View style={{ gap: 4, flex: 1, minHeight: 0 }}>
          <Text
            style={{
              color: colors.foregroundMuted,
              fontSize: type.badge,
              fontWeight: "600",
              paddingHorizontal: 8,
            }}
          >
            本文档章节
          </Text>
          <ScrollView style={{ flex: 1 }} contentContainerStyle={{ gap: 2 }}>
            {sections.map((sec) => {
              const isEditing = editingSectionId === sec.id;
              return (
                <Pressable
                  key={sec.id}
                  accessibilityRole="button"
                  onPress={() => {
                    if (editorMode === "sections" && canEdit) {
                      setEditingSectionId(sec.id);
                    }
                  }}
                  style={({ pressed }) => ({
                    paddingHorizontal: 10,
                    paddingVertical: 6,
                    borderRadius: 6,
                    backgroundColor: isEditing
                      ? colors.surface2
                      : pressed
                        ? colors.surface2
                        : "transparent",
                  })}
                >
                  <Text
                    numberOfLines={1}
                    style={{
                      color: isEditing ? accentText : colors.foregroundMuted,
                      fontSize: type.caption,
                      fontWeight: isEditing ? "600" : "400",
                    }}
                  >
                    {sec.title}
                  </Text>
                </Pressable>
              );
            })}
          </ScrollView>
        </View>
      ) : null}
    </View>
  );

  return (
    <View
      testID="projects-vision-editor"
      style={{ flex: 1, minHeight: 0, flexDirection: compact ? "column" : "row", backgroundColor: colors.surface0 }}
    >
      {!compact ? renderLeftRail() : null}

      <View style={{ flex: 1, minHeight: 0, backgroundColor: colors.surface0 }}>
        {/* Top editorial bar */}
        <View
          style={{
            paddingHorizontal: compact ? 14 : 24,
            paddingVertical: 10,
            borderBottomWidth: 1,
            borderBottomColor: colors.border,
            backgroundColor: colors.surface1,
            gap: 8,
          }}
        >
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              flexWrap: "wrap",
              gap: 8,
            }}
          >
            <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flex: 1, minWidth: 160 }}>
              {compact ? (
                <Pressable
                  accessibilityRole="button"
                  testID="vision-back-button-mobile"
                  onPress={onBack}
                  style={{ flexDirection: "row", alignItems: "center", gap: 4, paddingVertical: 4 }}
                >
                  <Icon name="ArrowLeft" size={15} color={colors.foregroundMuted} />
                  <Text style={{ color: colors.foregroundMuted, fontSize: type.sm }}>返回</Text>
                </Pressable>
              ) : null}
              <View style={{ flex: 1, gap: 2 }}>
                <Text
                  numberOfLines={1}
                  style={{ color: colors.foreground, fontSize: type.sm, fontWeight: "600" }}
                >
                  {loaded?.projectLabel ?? activeProject?.label ?? selectedKey}
                  {loaded?.sectionHeading ? ` · ${loaded.sectionHeading.replace(/^#+\s*/, "")}` : ""}
                </Text>
                <Text
                  numberOfLines={1}
                  style={{
                    color: colors.foregroundMuted,
                    fontSize: type.badge,
                  }}
                >
                  {loaded
                    ? loaded.editMode === "bot-pr"
                      ? "团队仓 · 保存后交归属 Manager 发起 PR"
                      : loaded.editMode === "direct"
                        ? canEdit
                          ? "与 Obsidian 双向同步 · 点击段落直接编辑"
                          : loaded.writeBlockedReason ?? "只读预览"
                        : "只读参考文档"
                    : editModeAuthoritySubtitle(activeProject?.visionEditMode)}
                </Text>
              </View>
            </View>

            <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              {loaded ? (
                <View
                  style={{
                    flexDirection: "row",
                    borderRadius: 7,
                    borderWidth: 1,
                    borderColor: colors.border,
                    backgroundColor: colors.surface0,
                    padding: 2,
                    gap: 2,
                  }}
                >
                  <Pressable
                    accessibilityRole="button"
                    onPress={() => setEditorMode("sections")}
                    style={{
                      paddingHorizontal: 9,
                      paddingVertical: 4,
                      borderRadius: 5,
                      backgroundColor: editorMode === "sections" ? colors.surface2 : "transparent",
                    }}
                  >
                    <Text
                      style={{
                        color:
                          editorMode === "sections" ? colors.foreground : colors.foregroundMuted,
                        fontSize: type.badge,
                        fontWeight: "600",
                      }}
                    >
                      分段编辑
                    </Text>
                  </Pressable>
                  <Pressable
                    accessibilityRole="button"
                    testID="vision-mode-raw"
                    onPress={() => {
                      setEditorMode("raw");
                      setEditingSectionId(null);
                    }}
                    style={{
                      paddingHorizontal: 9,
                      paddingVertical: 4,
                      borderRadius: 5,
                      backgroundColor: editorMode === "raw" ? colors.surface2 : "transparent",
                    }}
                  >
                    <Text
                      style={{
                        color: editorMode === "raw" ? colors.foreground : colors.foregroundMuted,
                        fontSize: type.badge,
                        fontWeight: "600",
                      }}
                    >
                      全文 Markdown
                    </Text>
                  </Pressable>
                </View>
              ) : null}

              {isDirty ? (
                <Pressable
                  accessibilityRole="button"
                  disabled={saving}
                  onPress={() => {
                    if (activeLoaded) {
                      delete draftsByProjectRef.current[selectedKey];
                      setDraft(activeLoaded.content);
                    }
                    setConflictState(null);
                    setEditingSectionId(null);
                  }}
                  style={{ paddingHorizontal: 8, paddingVertical: 5 }}
                >
                  <Text style={{ color: colors.foregroundMuted, fontSize: type.sm }}>还原</Text>
                </Pressable>
              ) : null}

              {canEdit ? (
                <Pressable
                  accessibilityRole="button"
                  testID="vision-save-button"
                  disabled={!isDirty || saving}
                  onPress={() => void handleSave(false)}
                  style={{
                    paddingHorizontal: 13,
                    paddingVertical: 6,
                    borderRadius: 8,
                    backgroundColor: isDirty ? colors.accent : colors.surface2,
                    opacity: !isDirty || saving ? 0.55 : 1,
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 6,
                  }}
                >
                  <Icon
                    name={loaded?.editMode === "bot-pr" ? "GitPullRequest" : "Check"}
                    size={13}
                    color={isDirty ? colors.accentForeground : colors.foregroundMuted}
                  />
                  <Text
                    style={{
                      color: isDirty ? colors.accentForeground : colors.foregroundMuted,
                      fontSize: type.sm,
                      fontWeight: "600",
                    }}
                  >
                    {saving
                      ? "提交中…"
                      : loaded?.editMode === "bot-pr"
                        ? "交 Manager 提 PR"
                        : "保存至 Obsidian"}
                  </Text>
                </Pressable>
              ) : null}
            </View>
          </View>

          {compact && visionProjects.length > 1 ? (
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              contentContainerStyle={{ flexDirection: "row", gap: 6 }}
            >
              {visionProjects.map((proj) => {
                const active = proj.key === selectedKey;
                return (
                  <Pressable
                    key={proj.key}
                    accessibilityRole="button"
                    onPress={() => setSelectedKey(proj.key)}
                    style={{
                      paddingHorizontal: 10,
                      paddingVertical: 4,
                      borderRadius: 999,
                      borderWidth: 1,
                      borderColor: active ? colors.accent : colors.border,
                      backgroundColor: active ? colors.surface2 : colors.surface0,
                    }}
                  >
                    <Text
                      style={{
                        color: active ? colors.foreground : colors.foregroundMuted,
                        fontSize: type.caption,
                        fontWeight: active ? "600" : "500",
                      }}
                    >
                      {proj.label}
                    </Text>
                  </Pressable>
                );
              })}
            </ScrollView>
          ) : null}

          {prStatus ? (
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                paddingHorizontal: 10,
                paddingVertical: 6,
                borderRadius: 8,
                backgroundColor: colors.surface0,
                borderWidth: 1,
                borderColor: colors.border,
                gap: 8,
              }}
            >
              <Text style={{ color: colors.foregroundMuted, fontSize: type.caption, flex: 1 }}>
                {formatPrStatusLabel(prStatus)}
                {prStatus.prUrl ? ` · ${prStatus.prUrl}` : ""}
              </Text>
              {prStatus.state === "delivery-unknown" && isDirty && canEdit ? (
                <Pressable
                  accessibilityRole="button"
                  onPress={() => void handleSave(true)}
                >
                  <Text style={{ color: colors.statusWarning, fontSize: type.caption, fontWeight: "600" }}>
                    强制重派
                  </Text>
                </Pressable>
              ) : null}
            </View>
          ) : null}
        </View>

        {conflictState ? (
          <View
            style={{
              marginHorizontal: compact ? 14 : 24,
              marginTop: 12,
              padding: 12,
              borderRadius: 10,
              borderWidth: 1,
              borderColor: colors.statusWarning,
              backgroundColor: colors.surface1,
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 10,
            }}
          >
            <Text style={{ color: colors.statusWarning, fontSize: type.caption, flex: 1 }}>
              {conflictState.message}
            </Text>
            <Pressable
              accessibilityRole="button"
              onPress={handleLoadConflictLatest}
              style={{
                paddingHorizontal: 10,
                paddingVertical: 5,
                borderRadius: 6,
                backgroundColor: colors.surface2,
              }}
            >
              <Text style={{ color: colors.foreground, fontSize: type.caption, fontWeight: "600" }}>
                载入最新版本
              </Text>
            </Pressable>
          </View>
        ) : null}

        {loading ? (
          <View style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: 32 }}>
            <Loading />
          </View>
        ) : loadError ? (
          <View style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: 32, gap: 10 }}>
            <Text style={{ color: colors.foregroundMuted, fontSize: type.base }}>{loadError}</Text>
            <Pressable
              accessibilityRole="button"
              onPress={() => void loadVision(selectedKey)}
              style={{
                paddingHorizontal: 12,
                paddingVertical: 6,
                borderRadius: 8,
                borderWidth: 1,
                borderColor: colors.border,
                backgroundColor: colors.surface1,
              }}
            >
              <Text style={{ color: colors.foreground, fontSize: type.sm }}>重新加载</Text>
            </Pressable>
          </View>
        ) : (
          <ScrollView
            style={{ flex: 1 }}
            contentContainerStyle={{
              alignItems: "center",
              paddingHorizontal: compact ? 16 : 36,
              paddingVertical: compact ? 18 : 28,
            }}
          >
            <View style={{ width: "100%", maxWidth: 720, gap: 16 }}>
              {loaded?.editMode === "bot-pr" && isDirty && canEdit ? (
                <TextInput
                  value={prSummary}
                  onChangeText={setPrSummary}
                  placeholder="可选：一句话说明这次 Vision 修订原因（写入 PR 描述）"
                  placeholderTextColor={colors.foregroundMuted}
                  style={{
                    color: colors.foreground,
                    backgroundColor: colors.surface1,
                    borderWidth: 1,
                    borderColor: colors.border,
                    borderRadius: 9,
                    paddingHorizontal: 12,
                    paddingVertical: 8,
                    fontSize: type.sm,
                  }}
                />
              ) : null}

              {editorMode === "raw" ? (
                <TextInput
                  testID="vision-raw-textarea"
                  multiline
                  editable={canEdit}
                  value={draft}
                  onChangeText={(nextText) => updateDraftForSelected(nextText, activeLoaded)}
                  placeholder="Vision Markdown 正文"
                  placeholderTextColor={colors.foregroundMuted}
                  style={{
                    width: "100%",
                    color: colors.foreground,
                    backgroundColor: colors.surface1,
                    borderWidth: 1,
                    borderColor: colors.border,
                    borderRadius: 12,
                    padding: 16,
                    fontSize: type.content,
                    lineHeight: type.lineHeight(type.content, 1.65),
                    minHeight: 460,
                    textAlignVertical: "top",
                  }}
                />
              ) : (
                sections.map((sec) => {
                  const isEditing = editingSectionId === sec.id;
                  if (isEditing && canEdit) {
                    return (
                      <View
                        key={sec.id}
                        testID={`vision-section-editor-${sec.id}`}
                        style={{
                          width: "100%",
                          borderRadius: 12,
                          borderWidth: 1,
                          borderColor: colors.accent,
                          backgroundColor: colors.surface1,
                          padding: 14,
                          gap: 10,
                        }}
                      >
                        <View
                          style={{
                            flexDirection: "row",
                            alignItems: "center",
                            justifyContent: "space-between",
                          }}
                        >
                          <Text style={{ color: accentText, fontSize: type.badge, fontWeight: "600" }}>
                            正在直接编辑 · {sec.title}
                          </Text>
                          <Pressable
                            accessibilityRole="button"
                            onPress={() => setEditingSectionId(null)}
                            style={{
                              paddingHorizontal: 10,
                              paddingVertical: 4,
                              borderRadius: 6,
                              backgroundColor: colors.surface2,
                            }}
                          >
                            <Text style={{ color: colors.foreground, fontSize: type.badge, fontWeight: "600" }}>
                              完成本段
                            </Text>
                          </Pressable>
                        </View>
                        <TextInput
                          multiline
                          value={sec.rawMarkdown}
                          onChangeText={(nextText) => handleSectionChange(sec.id, nextText)}
                          style={{
                            width: "100%",
                            color: colors.foreground,
                            backgroundColor: colors.surface0,
                            borderWidth: 1,
                            borderColor: colors.border,
                            borderRadius: 8,
                            padding: 12,
                            fontSize: type.content,
                            lineHeight: type.lineHeight(type.content, 1.6),
                            minHeight: 140,
                            textAlignVertical: "top",
                          }}
                        />
                      </View>
                    );
                  }
                  return (
                    <Pressable
                      key={sec.id}
                      testID={`vision-section-${sec.id}`}
                      disabled={!canEdit}
                      onPress={() => {
                        if (canEdit) setEditingSectionId(sec.id);
                      }}
                      style={({ pressed }) => ({
                        width: "100%",
                        alignItems: "stretch",
                        borderRadius: 10,
                        paddingHorizontal: 12,
                        paddingVertical: 8,
                        borderWidth: 1,
                        borderColor: canEdit && pressed ? colors.border : "transparent",
                        backgroundColor: canEdit && pressed ? colors.surface1 : "transparent",
                      })}
                    >
                      <View style={{ width: "100%", alignItems: "stretch" }}>
                        <Markdown>{sec.rawMarkdown.trim() || "（空章节，点击开始编辑）"}</Markdown>
                      </View>
                    </Pressable>
                  );
                })
              )}
            </View>
          </ScrollView>
        )}
      </View>
    </View>
  );
}
