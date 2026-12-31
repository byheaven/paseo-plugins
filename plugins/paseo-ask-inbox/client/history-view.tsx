import type { PluginTheme } from "@getpaseo/plugin";
import {
  Icon,
  Loading,
  Markdown,
  ScrollView,
  TextInput,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { extractFileLinks } from "../shared/file-links";
import {
  formatChosenAnswerSnapshot,
  isFeedbackEligibleAction,
} from "../shared/decision-feedback";
import {
  filterHistoryEntries,
  groupHistoryEntries,
  inferHistoryAnswersFromResponseText,
  isQuestionHistoryKind,
} from "../shared/history";
import { parseQuestionsFromHistoryMarkdown } from "../shared/history-resolver";
import {
  dedupeAnswerDisplayPrefixes,
  stripQuestionNumberPrefix,
} from "../shared/question-prefix";
import { isRateLimitHistoryEntry } from "../shared/recovery-contract";
import { formatContextualTimestamp } from "../shared/time-buckets";
import type {
  HistoryGroupMode,
  HistoryQuestionAnswer,
  HistoryTypeFilter,
  InboxHistoryAction,
  InboxHistoryEntry,
  LinkedFileRef,
  ParsedQuestion,
} from "../shared/types";
import { DecisionFeedbackButton } from "./decision-feedback-button";
import {
  useCardMarkedQuestionsSummary,
  useDecisionFeedback,
  useHostDecisionFeedbackSupported,
  useHostPerQuestionFeedbackSupported,
  useQuestionDecisionFeedback,
} from "./decision-feedback-store";
import { EngineIcon } from "./engine-icon";
import { FileLinksBar } from "./file-modal";
import {
  fetchAgentHistoryContent,
  markHistoryReportUnread,
  restoreDismissedHistoryQuestion,
  toggleDecisionFeedbackOnHost,
  toggleQuestionDecisionFeedbackOnHost,
} from "./inbox-data";
import { isAgentChatSupported, LiveChatPane } from "./live-chat-pane";
import { QuestionRecord } from "./question-record";
import { SettledSpinOffBanner } from "./spin-off-toggle";
import { accentTextColor, typeScale } from "./theme";

function resolveHistoryOpenedAt(entry: InboxHistoryEntry): string | undefined {
  if (entry.kind === "native-question" || entry.kind === "permission") return undefined;
  return (
    entry.openedAt ??
    (entry.kind === "structured-question" ? (entry.replyAtIso ?? undefined) : undefined)
  );
}

function HistoryFeedbackToggle({
  entry,
  theme,
  compact,
  revokeOnlyIfActive = false,
}: {
  readonly entry: InboxHistoryEntry;
  readonly theme: PluginTheme;
  readonly compact: boolean;
  readonly revokeOnlyIfActive?: boolean;
}) {
  const toast = useToast();
  const [toggling, setToggling] = useState(false);
  const supported = useHostDecisionFeedbackSupported(entry.serverId);
  const openedAt = resolveHistoryOpenedAt(entry);
  const { feedback, version } = useDecisionFeedback({
    serverId: entry.serverId,
    agentId: entry.agentId,
    cardId: entry.cardId,
    ledgerEntryId: entry.ledgerEntryId,
    openedAt,
    fallbackFeedback: entry.decisionFeedback,
    fallbackVersion: entry.decisionFeedbackVersion,
  });

  if (!supported || !isFeedbackEligibleAction(entry.kind, entry.action)) return null;
  if (!entry.cardId && !entry.ledgerEntryId) return null;
  if (revokeOnlyIfActive && feedback !== "skip_next_time") return null;

  const handleToggle = async () => {
    if (toggling) return;
    const nextFeedback = feedback === "skip_next_time" ? null : "skip_next_time";
    setToggling(true);
    try {
      const result = await toggleDecisionFeedbackOnHost({
        serverId: entry.serverId,
        hostLabel: entry.hostLabel,
        agentId: entry.agentId,
        ...(entry.cardId ? { cardId: entry.cardId } : {}),
        ...(entry.ledgerEntryId ? { ledgerEntryId: entry.ledgerEntryId } : {}),
        ...(openedAt ? { openedAt } : {}),
        ...(entry.handledAtMs > 0
          ? { settledAt: new Date(entry.handledAtMs).toISOString() }
          : {}),
        nextFeedback,
        expectedVersion: version,
      });
      if (result.conflict) {
        toast.show("标注已在其他设备更新，已同步最新状态", { variant: "info" });
      } else {
        toast.show(
          result.feedback === "skip_next_time"
            ? "已标：下次不再问"
            : revokeOnlyIfActive
              ? "已取消旧版整卡标注"
              : "已取消标注",
          { variant: "default" },
        );
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "保存标注失败");
    } finally {
      setToggling(false);
    }
  };

  return (
    <DecisionFeedbackButton
      active={feedback === "skip_next_time"}
      busy={toggling}
      compact={compact}
      size="sm"
      theme={theme}
      label={revokeOnlyIfActive ? "已标整卡（旧版）：点击取消" : undefined}
      testID={
        revokeOnlyIfActive
          ? "history-detail-legacy-decision-feedback-revoke"
          : "history-detail-decision-feedback-toggle"
      }
      onPress={() => void handleToggle()}
    />
  );
}

function HistoryQuestionFeedbackToggle({
  entry,
  question,
  questionIndex,
  questionCount,
  answer,
  theme,
  compact,
  testID,
}: {
  readonly entry: InboxHistoryEntry;
  readonly question: ParsedQuestion;
  readonly questionIndex: number;
  readonly questionCount: number;
  readonly answer?: HistoryQuestionAnswer;
  readonly theme: PluginTheme;
  readonly compact: boolean;
  readonly testID?: string;
}) {
  const toast = useToast();
  const [toggling, setToggling] = useState(false);
  const supported = useHostPerQuestionFeedbackSupported(entry.serverId);
  const openedAt = resolveHistoryOpenedAt(entry);
  const isSingleQuestion = questionCount === 1;
  const {
    active,
    questionFeedback,
    questionVersion,
    legacyCardActive,
    legacyCardVersion,
  } = useQuestionDecisionFeedback({
    serverId: entry.serverId,
    agentId: entry.agentId,
    cardId: entry.cardId,
    ledgerEntryId: entry.ledgerEntryId,
    openedAt,
    questionId: question.id,
    isSingleQuestion,
    fallbackQuestionFeedback: entry.questionFeedback,
    fallbackCardFeedback: entry.decisionFeedback,
    fallbackCardVersion: entry.decisionFeedbackVersion,
  });

  if (!supported || !isFeedbackEligibleAction(entry.kind, entry.action)) return null;
  if (!entry.cardId && !entry.ledgerEntryId) return null;

  const handleToggle = async () => {
    if (toggling) return;
    const nextFeedback = active ? null : "skip_next_time";
    setToggling(true);
    try {
      const result = await toggleQuestionDecisionFeedbackOnHost({
        serverId: entry.serverId,
        hostLabel: entry.hostLabel,
        agentId: entry.agentId,
        ...(entry.cardId ? { cardId: entry.cardId } : {}),
        ...(entry.ledgerEntryId ? { ledgerEntryId: entry.ledgerEntryId } : {}),
        ...(openedAt ? { openedAt } : {}),
        ...(entry.handledAtMs > 0
          ? { settledAt: new Date(entry.handledAtMs).toISOString() }
          : {}),
        questionId: question.id,
        questionIndex,
        questionTitle: question.title,
        chosenAnswer: formatChosenAnswerSnapshot(question, answer),
        nextFeedback,
        expectedVersion: questionVersion,
        questionRecordActive: questionFeedback === "skip_next_time",
        ...(nextFeedback === null && legacyCardActive
          ? { alsoRevokeLegacyCard: { expectedVersion: legacyCardVersion } }
          : {}),
      });
      if (result.conflict) {
        toast.show("标注已在其他设备更新，已同步最新状态", { variant: "info" });
      } else {
        toast.show(
          result.feedback === "skip_next_time" ? "已标：下次不再问" : "已取消标注",
          { variant: "default" },
        );
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "保存标注失败");
    } finally {
      setToggling(false);
    }
  };

  return (
    <DecisionFeedbackButton
      active={active}
      busy={toggling}
      compact={compact}
      size="sm"
      theme={theme}
      testID={testID ?? `history-question-decision-feedback-toggle-${question.id}`}
      onPress={() => void handleToggle()}
    />
  );
}

function HistoryRowFeedbackControl({
  entry,
  theme,
  compact,
}: {
  readonly entry: InboxHistoryEntry;
  readonly theme: PluginTheme;
  readonly compact: boolean;
}) {
  const colors = theme.colors;
  const accentText = accentTextColor(theme);
  const type = typeScale(theme, compact);
  const questions = entry.questions ?? [];
  const questionIds = useMemo(() => questions.map((q) => q.id), [questions]);
  const openedAt = resolveHistoryOpenedAt(entry);
  const summary = useCardMarkedQuestionsSummary({
    serverId: entry.serverId,
    agentId: entry.agentId,
    cardId: entry.cardId,
    ledgerEntryId: entry.ledgerEntryId,
    openedAt,
    questionIds,
    fallbackQuestionFeedback: entry.questionFeedback,
    fallbackCardFeedback: entry.decisionFeedback,
    fallbackCardVersion: entry.decisionFeedbackVersion,
  });

  if (!isFeedbackEligibleAction(entry.kind, entry.action)) return null;
  if (!entry.cardId && !entry.ledgerEntryId) return null;

  if (questions.length > 1) {
    if (summary.markedCount === 0 && !summary.legacyCardActive) return null;
    const badgeLabel =
      summary.markedCount > 0
        ? `已标 ${summary.markedCount} 题下次不再问`
        : "已标整卡（旧版）";
    return (
      <View
        testID={`history-row-marked-badge-${entry.id}`}
        accessibilityLabel={badgeLabel}
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 3,
          paddingHorizontal: 6,
          paddingVertical: 3,
          borderRadius: 6,
          borderWidth: 1,
          borderColor: colors.border,
          backgroundColor: colors.surface0,
          marginRight: 2,
        }}
      >
        <Icon name="MessageCircleOff" size={11} color={accentText} />
        {summary.markedCount > 0 ? (
          <Text
            style={{
              color: accentText,
              fontSize: type.badge,
              fontWeight: "600",
              fontVariant: ["tabular-nums"],
            }}
          >
            {summary.markedCount}
          </Text>
        ) : null}
      </View>
    );
  }

  if (questions.length === 1 && questions[0]) {
    return (
      <HistoryQuestionFeedbackToggle
        entry={entry}
        question={questions[0]}
        questionIndex={0}
        questionCount={1}
        answer={entry.answers?.[questions[0].id]}
        theme={theme}
        compact={compact}
        testID={`history-row-decision-feedback-toggle-${entry.id}`}
      />
    );
  }

  return <HistoryFeedbackToggle entry={entry} theme={theme} compact={compact} />;
}

function actionLabel(action: InboxHistoryAction): string {
  if (action === "answered") return "已回答";
  if (action === "dismissed") return "已忽略";
  if (action === "annotated") return "已批注";
  if (action === "approved") return "已允许";
  if (action === "denied") return "已拒绝";
  if (action === "retried") return "已重试";
  if (action === "delegated") return "已交 Bot";
  if (action === "acknowledged") return "已确认";
  return "已读";
}

function actionColor(action: InboxHistoryAction, theme: PluginTheme): string {
  const colors = theme.colors;
  if (action === "dismissed" || action === "read" || action === "acknowledged") {
    return colors.foregroundMuted;
  }
  if (action === "denied") return colors.statusDanger;
  return accentTextColor(theme);
}

function entryDotColor(entry: InboxHistoryEntry, theme: PluginTheme): string {
  const colors = theme.colors;
  if (entry.action === "dismissed") return colors.foregroundMuted;
  if (entry.kind === "permission") return colors.statusWarning;
  if (entry.kind === "error") {
    return isRateLimitHistoryEntry(entry) ? colors.statusWarning : colors.statusDanger;
  }
  if (entry.kind === "report") return colors.foregroundMuted;
  return accentTextColor(theme);
}

function responseBannerTitle(entry: InboxHistoryEntry): string {
  if (entry.action === "annotated") return "已发送批注";
  if (entry.action === "approved") return "审批结果";
  if (entry.action === "denied") return "已拒绝执行";
  if (entry.action === "retried") return "重试指令";
  if (entry.action === "delegated") return "交办记录";
  return "你的回复";
}

function contentSectionTitle(entry: InboxHistoryEntry): string {
  if (entry.kind === "report") return "原汇报内容";
  if (entry.kind === "permission") return "原审批内容";
  if (entry.kind === "error") {
    return isRateLimitHistoryEntry(entry) ? "原限额详情" : "原报错详情";
  }
  return "原提问与选项";
}

export interface HistoryFilterOption {
  id: HistoryTypeFilter;
  label: string;
  count: number;
}

export interface HistoryGroupOption {
  id: HistoryGroupMode;
  label: string;
}

function buildCompactDecisionSummary(
  questions: readonly ParsedQuestion[],
  answers: Readonly<Record<string, HistoryQuestionAnswer>>,
): { parts: string[]; matchedCount: number } {
  const isMulti = questions.length > 1;
  const parts: string[] = [];
  let matchedCount = 0;

  for (let i = 0; i < questions.length; i++) {
    const q = questions[i]!;
    const ans = answers[q.id];
    if (!ans) continue;
    const prefix = isMulti ? `${q.number ?? i + 1}. ` : "";
    if (ans.skipped) {
      matchedCount += 1;
      parts.push(isMulti ? `${prefix}跳过` : "已跳过");
    } else if (ans.letters.length > 0) {
      matchedCount += 1;
      const joined = ans.letters.join("+");
      parts.push(isMulti ? `${prefix}${joined}` : `已选 ${joined}`);
    } else if (ans.customText?.trim()) {
      matchedCount += 1;
      parts.push(isMulti ? `${prefix}自定义` : "已填写自定义回复");
    }
  }

  return { parts, matchedCount };
}

export interface HistoryViewProps {
  entries: readonly InboxHistoryEntry[];
  isLoading: boolean;
  groupMode: HistoryGroupMode;
  typeFilter: HistoryTypeFilter;
  filterOptions?: readonly HistoryFilterOption[];
  groupOptions?: readonly HistoryGroupOption[];
  onChangeGroupMode?: (mode: HistoryGroupMode) => void;
  onChangeTypeFilter?: (filter: HistoryTypeFilter) => void;
  theme: PluginTheme;
  compact: boolean;
  onResetFilters: () => void;
  onOpenAgent: (serverId: string, agentId: string) => void;
  onOpenFile: (entry: InboxHistoryEntry, ref: LinkedFileRef) => void;
  onMarkedUnread: (entry: InboxHistoryEntry) => void;
}

export function HistoryView({
  entries,
  isLoading,
  groupMode,
  typeFilter,
  filterOptions = [],
  groupOptions = [],
  onChangeGroupMode,
  onChangeTypeFilter,
  theme,
  compact,
  onResetFilters,
  onOpenAgent,
  onOpenFile,
  onMarkedUnread,
}: HistoryViewProps) {
  const colors = theme.colors;
  const accentText = accentTextColor(theme);
  const type = typeScale(theme, compact);
  const toast = useToast();
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(() => entries[0]?.id ?? null);
  const [mobileListOpen, setMobileListOpen] = useState(false);
  const [contextOpen, setContextOpen] = useState(false);
  const [rawReplyOpen, setRawReplyOpen] = useState(false);
  const [followUpOpen, setFollowUpOpen] = useState(false);
  const [detailMode, setDetailMode] = useState<"summary" | "chat">("summary");
  const [restoring, setRestoring] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const supportsAgentChat = isAgentChatSupported();

  useEffect(() => {
    const timer = setInterval(() => setNowMs(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);

  const filteredEntries = useMemo(
    () => filterHistoryEntries(entries, { typeFilter, query: searchQuery }),
    [entries, typeFilter, searchQuery],
  );

  const sections = useMemo(
    () => groupHistoryEntries(filteredEntries, groupMode, nowMs),
    [filteredEntries, groupMode, nowMs],
  );

  const orderedEntries = useMemo(
    () => sections.flatMap((section) => section.items),
    [sections],
  );

  useEffect(() => {
    if (orderedEntries.length === 0) return;
    if (selectedId && orderedEntries.some((entry) => entry.id === selectedId)) return;
    setSelectedId(orderedEntries[0]!.id);
  }, [orderedEntries, selectedId]);

  const activeEntry = useMemo<InboxHistoryEntry | null>(() => {
    if (orderedEntries.length === 0) return null;
    if (selectedId) {
      const found = orderedEntries.find((entry) => entry.id === selectedId);
      if (found) return found;
    }
    return orderedEntries[0] ?? null;
  }, [orderedEntries, selectedId]);

  useEffect(() => {
    setFollowUpOpen(false);
    setRawReplyOpen(false);
    const shortContext = (activeEntry?.contextText ?? "").trim();
    setContextOpen(shortContext.length > 0 && shortContext.length <= 360);
  }, [activeEntry?.id]);

  const activeIndex = activeEntry
    ? orderedEntries.findIndex((entry) => entry.id === activeEntry.id)
    : -1;

  const contentQuery = useQuery({
    queryKey: [
      "paseo-ask-inbox",
      "history-detail",
      activeEntry?.id ?? "",
      activeEntry?.replyAtIso ?? "",
    ],
    enabled: Boolean(activeEntry),
    staleTime: 30_000,
    queryFn: async () => {
      if (!activeEntry) return null;
      return fetchAgentHistoryContent(activeEntry);
    },
  });

  const parsedFromSnapshot = useMemo(() => {
    if (!activeEntry || !isQuestionHistoryKind(activeEntry.kind)) return null;
    if (activeEntry.questions && activeEntry.questions.length > 0) return null;
    return parseQuestionsFromHistoryMarkdown(activeEntry.askedPromptText);
  }, [activeEntry]);

  const resolvedQuestions = useMemo<readonly ParsedQuestion[]>(() => {
    if (!activeEntry || !isQuestionHistoryKind(activeEntry.kind)) return [];
    if (activeEntry.questions && activeEntry.questions.length > 0) {
      return activeEntry.questions;
    }
    if (contentQuery.data?.recoveredQuestions && contentQuery.data.recoveredQuestions.length > 0) {
      return contentQuery.data.recoveredQuestions;
    }
    if (parsedFromSnapshot?.questions && parsedFromSnapshot.questions.length > 0) {
      return parsedFromSnapshot.questions;
    }
    return [];
  }, [activeEntry, contentQuery.data?.recoveredQuestions, parsedFromSnapshot]);

  const displayedResponse = useMemo(() => {
    if (!activeEntry) return "";
    return (
      activeEntry.responseText ||
      contentQuery.data?.userReplyText ||
      activeEntry.responsePreview ||
      ""
    ).trim();
  }, [activeEntry, contentQuery.data?.userReplyText]);

  const resolvedAnswers = useMemo<Readonly<Record<string, HistoryQuestionAnswer>>>(() => {
    if (!activeEntry || resolvedQuestions.length === 0) return {};
    if (activeEntry.answers && Object.keys(activeEntry.answers).length > 0) {
      return activeEntry.answers;
    }
    if (activeEntry.action === "answered" && displayedResponse) {
      return inferHistoryAnswersFromResponseText(resolvedQuestions, displayedResponse);
    }
    return {};
  }, [activeEntry, resolvedQuestions, displayedResponse]);

  const rawAskedMarkdown = contentQuery.data?.askedText || activeEntry?.askedPromptText || "";
  const askedMarkdown =
    activeEntry && isRateLimitHistoryEntry(activeEntry)
      ? rawAskedMarkdown.replace(/^\*\*执行出错\*\*(?=\s|$)/, "**额度受限**")
      : rawAskedMarkdown;
  const contextMarkdown = useMemo(() => {
    if (!activeEntry) return "";
    const fromTimeline = contentQuery.data?.recoveredContext?.trim() ?? "";
    const fromEntry = activeEntry.contextText.trim();
    const fromParsed = parsedFromSnapshot?.context.trim() ?? "";
    return fromTimeline || fromEntry || fromParsed;
  }, [activeEntry, contentQuery.data?.recoveredContext, parsedFromSnapshot]);
  const followUpMarkdown = contentQuery.data?.followUpText || "";

  const detailFileLinks = useMemo(() => {
    const questionText = resolvedQuestions
      .map((q) => [q.title, ...q.options.map((o) => `${o.label} ${o.description ?? ""}`)].join("\n"))
      .join("\n");
    const combined = [contextMarkdown, askedMarkdown, questionText, followUpMarkdown]
      .filter(Boolean)
      .join("\n\n");
    return extractFileLinks(combined);
  }, [contextMarkdown, askedMarkdown, resolvedQuestions, followUpMarkdown]);

  const hasActiveFilter = typeFilter !== "all" || searchQuery.trim().length > 0;

  const handleClearAllFilters = () => {
    setSearchQuery("");
    onResetFilters();
  };

  const handleMarkUnread = async (entry: InboxHistoryEntry) => {
    if (restoring) return;
    setRestoring(true);
    try {
      await markHistoryReportUnread(entry);
      toast.show(`已重标为未读：${entry.title}`, { variant: "success" });
      onMarkedUnread(entry);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "操作失败");
    } finally {
      setRestoring(false);
    }
  };

  const handleRestoreDismissed = async (entry: InboxHistoryEntry) => {
    if (restoring) return;
    setRestoring(true);
    try {
      const result = await restoreDismissedHistoryQuestion(entry);
      if (result.status === "stale") {
        toast.show(result.message ?? "该对话已有新进展", { variant: "info" });
        return;
      }
      toast.show(`已恢复到待处理：${entry.title}`, { variant: "success" });
      onMarkedUnread(entry);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "恢复失败");
    } finally {
      setRestoring(false);
    }
  };

  if (isLoading && entries.length === 0) {
    return (
      <View style={{ flex: 1, alignItems: "center", justifyContent: "center" }}>
        <Loading />
      </View>
    );
  }

  if (entries.length === 0) {
    return (
      <View
        testID="inbox-history-empty"
        style={{
          flex: 1,
          alignItems: "center",
          justifyContent: "center",
          padding: 32,
          gap: 10,
        }}
      >
        <Icon name="History" size={30} color={colors.foregroundMuted} />
        <Text style={{ color: colors.foreground, fontSize: type.lg, fontWeight: "600" }}>
          暂无历史记录
        </Text>
        <Text style={{ color: colors.foregroundMuted, fontSize: type.base, textAlign: "center" }}>
          最近 30 天内处理过的提问、审批、汇报和异常都会保存在这里
        </Text>
      </View>
    );
  }

  const renderSearchBar = () => (
    <View
      style={{
        paddingHorizontal: 10,
        paddingTop: 10,
        paddingBottom: 6,
      }}
    >
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 7,
          paddingHorizontal: 9,
          minHeight: compact ? 38 : 32,
          borderRadius: 8,
          borderWidth: 1,
          borderColor: searchQuery.trim() ? colors.accent : colors.border,
          backgroundColor: colors.surface0,
        }}
      >
        <Icon name="Search" size={13} color={colors.foregroundMuted} />
        <TextInput
          testID="inbox-history-search-input"
          accessibilityLabel="搜索历史记录"
          value={searchQuery}
          onChangeText={setSearchQuery}
          placeholder="搜索标题、问题、选项或回复…"
          placeholderTextColor={colors.foregroundMuted}
          style={{
            flex: 1,
            color: colors.foreground,
            fontSize: type.sm,
            paddingVertical: 4,
          }}
        />
        {searchQuery.length > 0 ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="清空搜索"
            testID="inbox-history-search-clear"
            onPress={() => setSearchQuery("")}
            style={{
              width: 20,
              height: 20,
              borderRadius: 10,
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <Icon name="X" size={12} color={colors.foregroundMuted} />
          </Pressable>
        ) : null}
      </View>
    </View>
  );

  const renderRow = (entry: InboxHistoryEntry) => {
    const selected = activeEntry?.id === entry.id;
    const questionCount = entry.questions?.length ?? 0;
    const displaySummary = entry.questions?.[0]
      ? stripQuestionNumberPrefix(entry.summary, entry.questions[0].number ?? 1)
      : entry.summary;
    const previewLine = entry.responsePreview
      ? `回复：${dedupeAnswerDisplayPrefixes(entry.responsePreview)}`
      : displaySummary;

    return (
      <View
        key={entry.id}
        style={{
          flexDirection: "row",
          alignItems: "center",
          borderRadius: 9,
          borderWidth: 1,
          borderColor: selected ? colors.accent : "transparent",
          backgroundColor: selected ? colors.surface2 : "transparent",
          paddingRight: 4,
          gap: 4,
        }}
      >
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ selected }}
          testID={`inbox-history-row-${entry.id}`}
          onPress={() => {
            setSelectedId(entry.id);
            setMobileListOpen(false);
          }}
          style={({ pressed }) => ({
            flex: 1,
            minWidth: 0,
            paddingHorizontal: 10,
            paddingVertical: 9,
            borderRadius: 8,
            backgroundColor: !selected && pressed ? colors.surface2 : "transparent",
            gap: 4,
          })}
        >
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 6,
            }}
          >
            <View style={{ flex: 1, flexDirection: "row", alignItems: "center", gap: 6, minWidth: 0 }}>
              <View
                style={{
                  width: 6,
                  height: 6,
                  borderRadius: 3,
                  backgroundColor: entryDotColor(entry, theme),
                }}
              />
              <Text
                numberOfLines={1}
                style={{
                  flex: 1,
                  color: colors.foreground,
                  fontSize: type.sm,
                  fontWeight: selected ? "600" : "500",
                }}
              >
                {entry.title}
              </Text>
            </View>
            <Text
              style={{
                color: colors.foregroundMuted,
                fontSize: type.badge,
                fontVariant: ["tabular-nums"],
              }}
            >
              {formatContextualTimestamp(entry.handledAtMs, nowMs, { compact: true })}
            </Text>
          </View>

          {previewLine ? (
            <Text
              numberOfLines={1}
              style={{
                color: colors.foregroundMuted,
                fontSize: type.caption,
                lineHeight: type.lineHeight(type.caption, 1.45),
                paddingLeft: 12,
              }}
            >
              {previewLine}
            </Text>
          ) : null}

          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              flexWrap: "wrap",
              gap: 5,
              marginTop: 1,
              paddingLeft: 12,
            }}
          >
            {groupMode !== "project" ? (
              <View
                style={{
                  paddingHorizontal: 5,
                  paddingVertical: 1,
                  borderRadius: 4,
                  backgroundColor: colors.surface0,
                }}
              >
                <Text style={{ color: colors.foreground, fontSize: type.badge, fontWeight: "600" }}>
                  {entry.projectLabel}
                </Text>
              </View>
            ) : null}
            {groupMode !== "host" ? (
              <View
                style={{
                  paddingHorizontal: 5,
                  paddingVertical: 1,
                  borderRadius: 4,
                  backgroundColor: colors.surface0,
                }}
              >
                <Text style={{ color: colors.foregroundMuted, fontSize: type.badge, fontWeight: "600" }}>
                  {entry.hostLabel}
                </Text>
              </View>
            ) : null}
            <Text
              style={{
                color: actionColor(entry.action, theme),
                fontSize: type.badge,
                fontWeight: "600",
              }}
            >
              {actionLabel(entry.action)}
            </Text>
            {questionCount > 1 ? (
              <Text style={{ color: colors.foregroundMuted, fontSize: type.badge}}>
                · {questionCount} 题
              </Text>
            ) : null}
          </View>
        </Pressable>
        <HistoryRowFeedbackControl entry={entry} theme={theme} compact={compact} />
      </View>
    );
  };

  const renderGroupedList = () => {
    if (sections.length === 0) {
      return (
        <View
          testID="inbox-history-filter-empty"
          style={{
            paddingHorizontal: 16,
            paddingVertical: 28,
            alignItems: "center",
            gap: 10,
          }}
        >
          <Text style={{ color: colors.foregroundMuted, fontSize: type.sm, textAlign: "center" }}>
            没有匹配当前筛选的历史记录
          </Text>
          {hasActiveFilter ? (
            <Pressable
              accessibilityRole="button"
              testID="inbox-history-clear-filters"
              onPress={handleClearAllFilters}
              style={({ pressed }) => ({
                paddingHorizontal: 12,
                paddingVertical: 6,
                borderRadius: 7,
                borderWidth: 1,
                borderColor: colors.border,
                backgroundColor: pressed ? colors.surface2 : colors.surface0,
              })}
            >
              <Text style={{ color: colors.foreground, fontSize: type.caption, fontWeight: "500" }}>
                清除筛选
              </Text>
            </Pressable>
          ) : null}
        </View>
      );
    }

    return (
      <>
        {sections.map((section) => (
          <View key={section.key} style={{ gap: 3, marginBottom: 10 }}>
            <View
              testID={`inbox-history-section-${section.key}`}
              style={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                paddingHorizontal: 8,
                paddingTop: 4,
                paddingBottom: 2,
              }}
            >
              <Text
                numberOfLines={1}
                style={{
                  color: colors.foregroundMuted,
                  fontSize: type.badge,
                  fontWeight: "700",
                }}
              >
                {section.label}
              </Text>
              <Text
                style={{
                  color: colors.foregroundMuted,
                  fontSize: type.badge,
                  fontVariant: ["tabular-nums"],
                }}
              >
                {section.items.length}
              </Text>
            </View>
            {section.items.map(renderRow)}
          </View>
        ))}
      </>
    );
  };

  const renderStructuredQuestions = (entry: InboxHistoryEntry) => {
    const isMulti = resolvedQuestions.length > 1;
    const hasStableQuestionIds =
      Boolean(entry.questions && entry.questions.length > 0) ||
      Boolean(contentQuery.data?.recoveredQuestions && contentQuery.data.recoveredQuestions.length > 0) ||
      resolvedQuestions.length === 1;
    return (
      <View testID="inbox-history-questions-deck" style={{ gap: 12 }}>
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
          }}
        >
          <Text style={{ color: colors.foregroundMuted, fontSize: type.sm, fontWeight: "600" }}>
            当时问题与全部选项{isMulti ? ` · 共 ${resolvedQuestions.length} 题` : ""}
          </Text>
          {entry.action === "dismissed" ? (
            <Text style={{ color: colors.foregroundMuted, fontSize: type.caption}}>已忽略未作答</Text>
          ) : null}
        </View>

        {resolvedQuestions.map((question, qIndex) => (
          <QuestionRecord
            key={question.id}
            question={question}
            displayNumber={question.number ?? (isMulti ? qIndex + 1 : null)}
            answer={resolvedAnswers[question.id]}
            theme={theme}
            compact={compact}
            trailing={
              hasStableQuestionIds ? (
                <HistoryQuestionFeedbackToggle
                  entry={entry}
                  question={question}
                  questionIndex={qIndex}
                  questionCount={resolvedQuestions.length}
                  answer={resolvedAnswers[question.id]}
                  theme={theme}
                  compact={compact}
                />
              ) : undefined
            }
          />
        ))}
      </View>
    );
  };

  const padH = compact ? 14 : 24;

  const renderDetail = (entry: InboxHistoryEntry) => {
    const isQuestion = isQuestionHistoryKind(entry.kind);
    const hasStructuredQuestions = isQuestion && resolvedQuestions.length > 0;
    const decisionSummary = hasStructuredQuestions
      ? buildCompactDecisionSummary(resolvedQuestions, resolvedAnswers)
      : { parts: [], matchedCount: 0 };
    const useCompactStructuredSummary = hasStructuredQuestions && decisionSummary.matchedCount > 0;

    return (
      <View style={{ flex: 1, minHeight: 0, backgroundColor: colors.surface0 }}>
        <View
          style={{
            paddingHorizontal: padH,
            paddingVertical: compact ? 12 : 16,
            borderBottomWidth: 1,
            borderBottomColor: colors.border,
            gap: 8,
          }}
        >
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 10,
            }}
          >
            <View style={{ flex: 1, flexDirection: "row", alignItems: "center", gap: 8, minWidth: 0 }}>
              <EngineIcon
                provider={entry.provider}
                hostId={entry.serverId}
                size={17}
                color={colors.foregroundMuted}
              />
              <Text
                numberOfLines={1}
                style={{
                  flexShrink: 1,
                  color: colors.foreground,
                  fontSize: compact ? type.lg : type.lg + 1,
                  fontWeight: "600",
                }}
              >
                {entry.title}
              </Text>
            </View>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
              {supportsAgentChat ? (
                <View
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    borderRadius: 7,
                    borderWidth: 1,
                    borderColor: colors.border,
                    backgroundColor: colors.surface1,
                    padding: 2,
                    gap: 2,
                  }}
                >
                  {(
                    [
                      { id: "summary", label: "摘要" },
                      { id: "chat", label: "原对话" },
                    ] as const
                  ).map((opt) => {
                    const active = detailMode === opt.id;
                    return (
                      <Pressable
                        key={opt.id}
                        accessibilityRole="button"
                        accessibilityState={{ selected: active }}
                        onPress={() => setDetailMode(opt.id)}
                        style={{
                          paddingHorizontal: 8,
                          paddingVertical: 4,
                          borderRadius: 5,
                          backgroundColor: active ? colors.surface2 : "transparent",
                        }}
                      >
                        <Text
                          style={{
                            color: active ? colors.foreground : colors.foregroundMuted,
                            fontSize: type.caption,
                            fontWeight: active ? "600" : "500",
                          }}
                        >
                          {opt.label}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
              ) : null}
              {entry.kind === "report" && !entry.archived ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="重标为未读"
                  disabled={restoring}
                  onPress={() => void handleMarkUnread(entry)}
                  style={({ pressed }) => ({
                    minHeight: 34,
                    paddingHorizontal: 10,
                    borderRadius: 8,
                    borderWidth: 1,
                    borderColor: colors.border,
                    backgroundColor: pressed ? colors.surface2 : colors.surface1,
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 5,
                    opacity: restoring ? 0.5 : 1,
                  })}
                >
                  <Icon name="RotateCcw" size={13} color={colors.foreground} />
                  <Text style={{ color: colors.foreground, fontSize: type.caption, fontWeight: "500" }}>
                    重标未读
                  </Text>
                </Pressable>
              ) : entry.action === "dismissed" &&
                !entry.archived &&
                (entry.kind === "structured-question" || entry.kind === "text-question") ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="恢复到待处理"
                  disabled={restoring}
                  onPress={() => void handleRestoreDismissed(entry)}
                  style={({ pressed }) => ({
                    minHeight: 34,
                    paddingHorizontal: 10,
                    borderRadius: 8,
                    borderWidth: 1,
                    borderColor: colors.border,
                    backgroundColor: pressed ? colors.surface2 : colors.surface1,
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 5,
                    opacity: restoring ? 0.5 : 1,
                  })}
                >
                  <Icon name="RotateCcw" size={13} color={colors.foreground} />
                  <Text style={{ color: colors.foreground, fontSize: type.caption, fontWeight: "500" }}>
                    恢复待办
                  </Text>
                </Pressable>
              ) : null}
              {!hasStructuredQuestions ? (
                <HistoryFeedbackToggle entry={entry} theme={theme} compact={compact} />
              ) : resolvedQuestions.length > 1 ? (
                <HistoryFeedbackToggle
                  entry={entry}
                  theme={theme}
                  compact={compact}
                  revokeOnlyIfActive
                />
              ) : null}
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="打开原对话"
                onPress={() => onOpenAgent(entry.serverId, entry.agentId)}
                style={({ pressed }) => ({
                  minHeight: 34,
                  paddingHorizontal: 10,
                  borderRadius: 8,
                  borderWidth: 1,
                  borderColor: colors.border,
                  backgroundColor: pressed ? colors.surface2 : colors.surface1,
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 5,
                })}
              >
                <Icon name="ExternalLink" size={13} color={colors.foregroundMuted} />
                <Text style={{ color: colors.foreground, fontSize: type.caption, fontWeight: "500" }}>
                  打开对话
                </Text>
              </Pressable>
            </View>
          </View>

          <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6 }}>
            <View
              style={{
                paddingHorizontal: 7,
                paddingVertical: 2,
                borderRadius: 5,
                backgroundColor: colors.surface2,
              }}
            >
              <Text style={{ color: colors.foreground, fontSize: type.badge, fontWeight: "600" }}>
                {entry.projectLabel}
              </Text>
            </View>
            <View
              style={{
                paddingHorizontal: 7,
                paddingVertical: 2,
                borderRadius: 5,
                backgroundColor: colors.surface1,
                borderWidth: 1,
                borderColor: colors.border,
              }}
            >
              <Text style={{ color: colors.foregroundMuted, fontSize: type.badge, fontWeight: "500" }}>
                {entry.hostLabel}
              </Text>
            </View>
            <View
              style={{
                paddingHorizontal: 7,
                paddingVertical: 2,
                borderRadius: 5,
                backgroundColor: colors.surface2,
              }}
            >
              <Text
                style={{
                  color: actionColor(entry.action, theme),
                  fontSize: type.badge,
                  fontWeight: "600",
                }}
              >
                {actionLabel(entry.action)}
              </Text>
            </View>
            {entry.archived ? (
              <Text style={{ color: colors.foregroundMuted, fontSize: type.caption}}>· 已归档</Text>
            ) : null}
            <Text
              style={{
                color: colors.foregroundMuted,
                fontSize: type.caption,
                fontVariant: ["tabular-nums"],
              }}
            >
              · {formatContextualTimestamp(entry.handledAtMs, nowMs)}
            </Text>
          </View>
        </View>

        {detailMode === "chat" && supportsAgentChat ? (
          <LiveChatPane
            agentId={entry.agentId}
            serverId={entry.serverId}
            theme={theme}
            compact={compact}
            composerMode="none"
            placeholder="继续追问该历史会话…"
            onOpenAgent={() => onOpenAgent(entry.serverId, entry.agentId)}
          />
        ) : (
          <ScrollView
            style={{ flex: 1, minHeight: 0 }}
            contentContainerStyle={{
              paddingHorizontal: padH,
              paddingVertical: compact ? 14 : 20,
              gap: 16,
              maxWidth: 800,
              width: "100%",
              alignSelf: "center",
            }}
          >
            {useCompactStructuredSummary ? (
              <View
                testID="inbox-history-decision-summary"
                style={{
                  borderRadius: 9,
                  borderWidth: 1,
                  borderColor: colors.border,
                  backgroundColor: colors.surface1,
                  paddingHorizontal: 12,
                  paddingVertical: 8,
                  flexDirection: "row",
                  alignItems: "center",
                  flexWrap: "wrap",
                  gap: 6,
                }}
              >
                <Text style={{ color: colors.foregroundMuted, fontSize: type.caption, fontWeight: "600" }}>
                  已选决策
                </Text>
                <Text
                  selectable
                  style={{
                    color: colors.foreground,
                    fontSize: type.caption,
                    fontWeight: "600",
                    fontVariant: ["tabular-nums"],
                  }}
                >
                  {decisionSummary.parts.join(" · ")}
                </Text>
              </View>
            ) : displayedResponse ? (
              <View
                testID="inbox-history-response-card"
                style={{
                  borderRadius: 11,
                  borderWidth: 1,
                  borderColor: accentText,
                  backgroundColor: colors.surface1,
                  padding: 14,
                  gap: 6,
                }}
              >
                <Text style={{ color: accentText, fontSize: type.caption, fontWeight: "600" }}>
                  {responseBannerTitle(entry)}
                </Text>
                <Text
                  selectable
                  style={{ color: colors.foreground, fontSize: type.content, lineHeight: type.lineHeight(type.content, 1.45)}}
                >
                  {dedupeAnswerDisplayPrefixes(displayedResponse)}
                </Text>
              </View>
            ) : null}

            {detailFileLinks.length > 0 ? (
              <View
                style={{
                  borderRadius: 10,
                  borderWidth: 1,
                  borderColor: colors.border,
                  backgroundColor: colors.surface1,
                  paddingHorizontal: 14,
                  paddingVertical: 10,
                  gap: 4,
                }}
              >
                <Text style={{ color: colors.foregroundMuted, fontSize: type.caption, fontWeight: "600" }}>
                  相关文件（点击直接预览）
                </Text>
                <FileLinksBar
                  links={detailFileLinks}
                  theme={theme}
                  onOpenFile={(ref) => onOpenFile(entry, ref)}
                />
              </View>
            ) : null}

            {hasStructuredQuestions ? (
              <>
                {renderStructuredQuestions(entry)}

                {contextMarkdown ? (
                  <View
                    style={{
                      borderRadius: 10,
                      borderWidth: 1,
                      borderColor: colors.border,
                      backgroundColor: colors.surface1,
                      overflow: "hidden",
                    }}
                  >
                    <Pressable
                      accessibilityRole="button"
                      accessibilityState={{ expanded: contextOpen }}
                      onPress={() => setContextOpen((prev) => !prev)}
                      style={{
                        minHeight: 40,
                        paddingHorizontal: 16,
                        paddingVertical: 10,
                        flexDirection: "row",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: 8,
                      }}
                    >
                      <Text style={{ color: colors.foregroundMuted, fontSize: type.sm, fontWeight: "600" }}>
                        当时背景与分析
                      </Text>
                      <Icon
                        name={contextOpen ? "ChevronUp" : "ChevronDown"}
                        size={15}
                        color={colors.foregroundMuted}
                      />
                    </Pressable>
                    {contextOpen ? (
                      <View
                        style={{
                          paddingHorizontal: 16,
                          paddingBottom: 16,
                          paddingTop: 10,
                          borderTopWidth: 1,
                          borderTopColor: colors.border,
                          alignItems: "stretch",
                        }}
                      >
                        <Markdown>{contextMarkdown}</Markdown>
                      </View>
                    ) : null}
                  </View>
                ) : null}
              </>
            ) : (
              <View
                style={{
                  borderRadius: 10,
                  borderWidth: 1,
                  borderColor: colors.border,
                  backgroundColor: colors.surface1,
                  padding: 16,
                  gap: 10,
                }}
              >
                <Text style={{ color: colors.foregroundMuted, fontSize: type.sm, fontWeight: "600" }}>
                  {contentSectionTitle(entry)}
                </Text>
                {contentQuery.isPending && !askedMarkdown ? (
                  <View style={{ paddingVertical: 20, alignItems: "center" }}>
                    <Loading />
                  </View>
                ) : askedMarkdown ? (
                  <View style={{ alignItems: "stretch", gap: 8 }}>
                    <Markdown>{askedMarkdown}</Markdown>
                  </View>
                ) : (
                  <Text style={{ color: colors.foregroundMuted, fontSize: type.content, lineHeight: type.lineHeight(type.content, 1.45)}}>
                    {entry.summary || "未能加载原始消息，可点击右上角「打开对话」查看完整记录。"}
                  </Text>
                )}
              </View>
            )}

            {entry.spinOffDispatch ? (
              <SettledSpinOffBanner
                topic={entry.spinOffTopic}
                dispatch={entry.spinOffDispatch}
                compact={compact}
                theme={theme}
              />
            ) : null}

            {useCompactStructuredSummary && displayedResponse ? (
              <View
                style={{
                  borderRadius: 10,
                  borderWidth: 1,
                  borderColor: colors.border,
                  backgroundColor: colors.surface1,
                  overflow: "hidden",
                }}
              >
                <Pressable
                  accessibilityRole="button"
                  accessibilityState={{ expanded: rawReplyOpen }}
                  testID="inbox-history-raw-reply-toggle"
                  onPress={() => setRawReplyOpen((prev) => !prev)}
                  style={{
                    minHeight: 40,
                    paddingHorizontal: 16,
                    paddingVertical: 10,
                    flexDirection: "row",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 8,
                  }}
                >
                  <Text style={{ color: colors.foregroundMuted, fontSize: type.sm, fontWeight: "600" }}>
                    原始回复文本
                  </Text>
                  <Icon
                    name={rawReplyOpen ? "ChevronUp" : "ChevronDown"}
                    size={15}
                    color={colors.foregroundMuted}
                  />
                </Pressable>
                {rawReplyOpen ? (
                  <View
                    testID="inbox-history-response-card"
                    style={{
                      paddingHorizontal: 16,
                      paddingBottom: 14,
                      paddingTop: 10,
                      borderTopWidth: 1,
                      borderTopColor: colors.border,
                    }}
                  >
                    <Text
                      selectable
                      style={{ color: colors.foreground, fontSize: type.sm, lineHeight: type.lineHeight(type.sm, 1.45)}}
                    >
                      {displayedResponse}
                    </Text>
                  </View>
                ) : null}
              </View>
            ) : null}

            {followUpMarkdown ? (
              <View
                style={{
                  borderRadius: 10,
                  borderWidth: 1,
                  borderColor: colors.border,
                  backgroundColor: colors.surface1,
                  overflow: "hidden",
                }}
              >
                <Pressable
                  accessibilityRole="button"
                  accessibilityState={{ expanded: followUpOpen }}
                  onPress={() => setFollowUpOpen((prev) => !prev)}
                  style={{
                    minHeight: 40,
                    paddingHorizontal: 16,
                    paddingVertical: 10,
                    flexDirection: "row",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 8,
                  }}
                >
                  <Text style={{ color: colors.foregroundMuted, fontSize: type.sm, fontWeight: "600" }}>
                    收到回复后的后续答复
                  </Text>
                  <Icon
                    name={followUpOpen ? "ChevronUp" : "ChevronDown"}
                    size={15}
                    color={colors.foregroundMuted}
                  />
                </Pressable>
                {followUpOpen ? (
                  <View
                    style={{
                      paddingHorizontal: 16,
                      paddingBottom: 16,
                      paddingTop: 10,
                      borderTopWidth: 1,
                      borderTopColor: colors.border,
                      alignItems: "stretch",
                    }}
                  >
                    <Markdown>{followUpMarkdown}</Markdown>
                  </View>
                ) : null}
              </View>
            ) : null}
          </ScrollView>
        )}
      </View>
    );
  };

  if (compact) {
    const mobilePanelVisible = mobileListOpen || orderedEntries.length === 0;
    const activeFilterLabel =
      typeFilter !== "all"
        ? filterOptions.find((opt) => opt.id === typeFilter)?.label ?? null
        : null;

    return (
      <View style={{ flex: 1, minHeight: 0 }}>
        <View
          style={{
            borderBottomWidth: 1,
            borderBottomColor: colors.border,
            backgroundColor: colors.surface1,
          }}
        >
          <View style={{ paddingHorizontal: 12, paddingVertical: 8 }}>
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ expanded: mobilePanelVisible }}
              testID="inbox-history-mobile-picker-toggle"
              onPress={() => setMobileListOpen((prev) => !prev)}
              style={({ pressed }) => ({
                minHeight: 38,
                paddingHorizontal: 11,
                paddingVertical: 7,
                borderRadius: 9,
                borderWidth: 1,
                borderColor: mobilePanelVisible || hasActiveFilter ? colors.accent : colors.border,
                backgroundColor: pressed ? colors.surface2 : colors.surface0,
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 8,
              })}
            >
              <View style={{ flex: 1, flexDirection: "row", alignItems: "center", gap: 6, minWidth: 0 }}>
                <Text
                  numberOfLines={1}
                  style={{
                    flexShrink: 1,
                    color: colors.foreground,
                    fontSize: type.caption,
                    fontWeight: "600",
                    fontVariant: ["tabular-nums"],
                  }}
                >
                  {orderedEntries.length > 0
                    ? `历史第 ${activeIndex + 1} / ${orderedEntries.length} 条${
                        activeEntry ? ` · ${activeEntry.projectLabel}` : ""
                      }`
                    : "无匹配历史记录"}
                </Text>
                {hasActiveFilter ? (
                  <View
                    style={{
                      paddingHorizontal: 5,
                      paddingVertical: 1,
                      borderRadius: 4,
                      backgroundColor: colors.surface2,
                    }}
                  >
                    <Text style={{ color: accentText, fontSize: type.badge, fontWeight: "600" }}>
                      {activeFilterLabel ?? "已搜索"}
                    </Text>
                  </View>
                ) : null}
              </View>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
                <Text style={{ color: colors.foregroundMuted, fontSize: type.caption, fontWeight: "500" }}>
                  {mobilePanelVisible ? "收起列表" : "筛选与列表"}
                </Text>
                <Icon
                  name={mobilePanelVisible ? "ChevronUp" : "ChevronDown"}
                  size={14}
                  color={colors.foregroundMuted}
                />
              </View>
            </Pressable>
          </View>

          {mobilePanelVisible ? (
            <View
              testID="inbox-history-mobile-panel"
              style={{
                borderTopWidth: 1,
                borderTopColor: colors.border,
                paddingBottom: 6,
              }}
            >
              {renderSearchBar()}

              {filterOptions.length > 1 && onChangeTypeFilter ? (
                <ScrollView
                  horizontal
                  showsHorizontalScrollIndicator={false}
                  contentContainerStyle={{
                    paddingHorizontal: 10,
                    paddingVertical: 4,
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 5,
                  }}
                >
                  {filterOptions.map((tab) => {
                    const active = typeFilter === tab.id;
                    return (
                      <View
                        key={tab.id}
                        style={{ flexDirection: "row", alignItems: "center", gap: 5, flexShrink: 0 }}
                      >
                        {tab.id === "dismissed" ? (
                          <View
                            style={{
                              width: 1,
                              height: 14,
                              backgroundColor: colors.border,
                              marginHorizontal: 2,
                              flexShrink: 0,
                            }}
                          />
                        ) : null}
                        <Pressable
                          accessibilityRole="button"
                          accessibilityState={{ selected: active }}
                          testID={`inbox-history-filter-${tab.id}`}
                          onPress={() => onChangeTypeFilter(tab.id)}
                          style={{
                            paddingHorizontal: 9,
                            paddingVertical: 4,
                            borderRadius: 6,
                            flexShrink: 0,
                            backgroundColor: active ? colors.surface2 : colors.surface0,
                            borderWidth: 1,
                            borderColor: active ? colors.accent : colors.border,
                          }}
                        >
                          <Text
                            numberOfLines={1}
                            style={{
                              color: active ? colors.foreground : colors.foregroundMuted,
                              fontSize: type.caption,
                              fontWeight: "600",
                              fontVariant: ["tabular-nums"],
                            }}
                          >
                            {tab.label} {tab.count}
                          </Text>
                        </Pressable>
                      </View>
                    );
                  })}
                </ScrollView>
              ) : null}

              {groupOptions.length > 0 && onChangeGroupMode ? (
                <View
                  style={{
                    paddingHorizontal: 10,
                    paddingTop: 4,
                    paddingBottom: 6,
                    flexDirection: "row",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 8,
                  }}
                >
                  <Text style={{ color: colors.foregroundMuted, fontSize: type.caption, fontWeight: "500" }}>
                    分组方式
                  </Text>
                  <View
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      borderRadius: 7,
                      borderWidth: 1,
                      borderColor: colors.border,
                      backgroundColor: colors.surface0,
                      padding: 2,
                      gap: 2,
                    }}
                  >
                    {groupOptions.map((opt) => {
                      const active = groupMode === opt.id;
                      return (
                        <Pressable
                          key={opt.id}
                          accessibilityRole="button"
                          accessibilityState={{ selected: active }}
                          testID={`inbox-history-group-${opt.id}`}
                          onPress={() => onChangeGroupMode(opt.id)}
                          style={{
                            paddingHorizontal: 8,
                            paddingVertical: 3,
                            borderRadius: 5,
                            backgroundColor: active ? colors.surface2 : "transparent",
                          }}
                        >
                          <Text
                            style={{
                              color: active ? colors.foreground : colors.foregroundMuted,
                              fontSize: type.caption,
                              fontWeight: active ? "600" : "500",
                            }}
                          >
                            {opt.label}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </View>
                </View>
              ) : null}

              <ScrollView
                style={{ maxHeight: 280 }}
                contentContainerStyle={{ paddingHorizontal: 8, paddingVertical: 4, gap: 4 }}
              >
                {renderGroupedList()}
              </ScrollView>
            </View>
          ) : null}
        </View>
        {activeEntry ? renderDetail(activeEntry) : <View style={{ flex: 1 }} />}
      </View>
    );
  }

  return (
    <View style={{ flex: 1, minHeight: 0, flexDirection: "row" }}>
      <View
        style={{
          width: 300,
          borderRightWidth: 1,
          borderRightColor: colors.border,
          backgroundColor: colors.surface1,
          minHeight: 0,
        }}
      >
        {renderSearchBar()}
        <ScrollView style={{ flex: 1, minHeight: 0 }} contentContainerStyle={{ padding: 10, paddingTop: 4 }}>
          {renderGroupedList()}
        </ScrollView>
      </View>
      <View style={{ flex: 1, minHeight: 0 }}>
        {activeEntry ? (
          renderDetail(activeEntry)
        ) : (
          <View style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: 32 }}>
            {renderGroupedList()}
          </View>
        )}
      </View>
    </View>
  );
}
