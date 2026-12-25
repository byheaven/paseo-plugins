import { describe, expect, test } from "bun:test";
import {
  countHistoryTypes,
  filterHistoryEntries,
  groupHistoryEntries,
  inferHistoryAnswersFromResponseText,
  isValidHistoryAction,
  mergeHostHistoryEntries,
  normalizeHistoryLedgerRecord,
} from "./history";
import {
  formatQuestionSnapshotMarkdown,
  parseQuestionsFromHistoryMarkdown,
  resolveHistoryDetailFromTimeline,
} from "./history-resolver";
import { resolveEntryParamViewMode, resolveSidebarTargetView } from "./inbox-navigation";
import type { InboxHistoryEntry, ParsedQuestion, ProjectedTimelineRow } from "./types";

const sampleQuestions: ParsedQuestion[] = [
  {
    id: "q-1",
    number: 1,
    title: "整体改造深度选哪条路线？",
    multiSelect: false,
    allowCustom: true,
    options: [
      { letter: "A", label: "根治跃升版", description: "新增历史账本与只读决策卡", recommended: true },
      { letter: "B", label: "稳妥局部版", description: "只做前端改动", recommended: false },
      { letter: "C", label: "最小减法", description: "仅去掉待查看", recommended: false },
    ],
  },
  {
    id: "q-2",
    number: 2,
    title: "需要启用哪些模块？（可多选）",
    multiSelect: true,
    allowCustom: true,
    options: [
      { letter: "A", label: "时间分组", recommended: true },
      { letter: "B", label: "关键词搜索", recommended: false },
      { letter: "C", label: "项目切换", recommended: false },
    ],
  },
];

function makeEntry(overrides: Partial<InboxHistoryEntry>): InboxHistoryEntry {
  return {
    id: "srv-1:agent-1:card-1:answered",
    serverId: "srv-1",
    hostLabel: "Host A",
    agentId: "agent-1",
    workspaceId: "ws-1",
    provider: "claude",
    kind: "structured-question",
    action: "answered",
    handledAtMs: new Date(2026, 11, 14, 15, 30, 0).getTime(),
    replyAtIso: new Date(2026, 11, 14, 15, 25, 0).toISOString(),
    title: "收件箱历史升级",
    projectKey: "workflow",
    projectLabel: "Workflow",
    summary: "整体改造深度选哪条路线？",
    responsePreview: "1. A. 根治跃升版",
    responseText: "1. A. 根治跃升版\n2. A. 时间分组 + B. 关键词搜索",
    contextText: "前置背景",
    askedPromptText: "",
    questions: sampleQuestions,
    isBot: false,
    scheduleId: null,
    archived: false,
    ...overrides,
  };
}

describe("history domain logic", () => {
  test("recognizes delegated alongside all valid history actions", () => {
    expect(isValidHistoryAction("delegated")).toBe(true);
    expect(isValidHistoryAction("answered")).toBe(true);
    expect(isValidHistoryAction("dismissed")).toBe(true);
    expect(isValidHistoryAction("unknown")).toBe(false);
  });

  test("infers structured per-question choices, multi-select, skips, and supplementary notes from replies", () => {
    const labeled = inferHistoryAnswersFromResponseText(
      sampleQuestions,
      "1. A. 根治跃升版（补充：同步修掉 delegated）\n2. A. 时间分组 + C. 项目切换",
    );
    expect(labeled["q-1"]).toEqual({
      letters: ["A"],
      customText: "同步修掉 delegated",
    });
    expect(labeled["q-2"]).toEqual({
      letters: ["A", "C"],
      customText: "",
    });

    const compactWithSkip = inferHistoryAnswersFromResponseText(
      sampleQuestions,
      "1B\n2：跳过",
    );
    expect(compactWithSkip["q-1"]).toEqual({ letters: ["B"], customText: "" });
    expect(compactWithSkip["q-2"]).toEqual({ letters: [], customText: "", skipped: true });

    const singleReply = inferHistoryAnswersFromResponseText(
      [sampleQuestions[0]!],
      "B. 稳妥局部版\n\n补充：先小步验证",
    );
    expect(singleReply["q-1"]).toEqual({
      letters: ["B"],
      customText: "先小步验证",
    });
  });

  test("merges multi-round ledger entries on the same agent without overwriting while deduplicating matching legacy metadata", () => {
    const round1 = makeEntry({
      id: "srv-1:agent-1:card-1:answered",
      cardId: "card-1",
      handledAtMs: 1_700_000_000_000,
      title: "多轮讨论",
      responseText: "1. A. 根治跃升版",
    });
    const round2 = makeEntry({
      id: "srv-1:agent-1:card-2:answered",
      cardId: "card-2",
      handledAtMs: 1_700_000_060_000,
      title: "多轮讨论",
      responseText: "1. B. 稳妥局部版",
    });
    const legacyRound2Duplicate = makeEntry({
      id: "srv-1:agent-1:1700000062000",
      cardId: undefined,
      handledAtMs: 1_700_000_062_000,
      questions: undefined,
      archived: true,
    });
    const legacyOlderAgent = makeEntry({
      id: "srv-1:agent-old:1699999000000",
      agentId: "agent-old",
      cardId: undefined,
      kind: "report",
      action: "read",
      handledAtMs: 1_699_999_000_000,
      questions: undefined,
      title: "每日简报",
    });

    const merged = mergeHostHistoryEntries({
      ledgerEntries: [round2, round1],
      legacyEntries: [legacyRound2Duplicate, legacyOlderAgent],
      archivedByAgentId: new Map([["agent-1", true]]),
    });

    expect(merged.map((e) => e.id)).toEqual([
      "srv-1:agent-1:card-2:answered",
      "srv-1:agent-1:card-1:answered",
      "srv-1:agent-old:1699999000000",
    ]);
    expect(merged[0]!.questions?.length).toBe(2);
    expect(merged[0]!.archived).toBe(true);
    expect(merged[1]!.archived).toBe(true);
  });

  test("an ignored card that was reopened and answered keeps only its answer", () => {
    const at = 1_700_000_000_000;
    const ignored = makeEntry({ id: "ignored", cardId: "card-1", action: "dismissed", handledAtMs: at });
    const answered = makeEntry({ id: "answered", cardId: "card-1", handledAtMs: at + 1_000 });
    const other = makeEntry({ id: "other", cardId: "card-2", action: "dismissed", handledAtMs: at });
    const ids = (ledgerEntries: typeof ignored[], legacyEntries: typeof ignored[]) =>
      mergeHostHistoryEntries({ ledgerEntries, legacyEntries }).map(({ id }) => id);
    expect(ids([ignored, answered, other], [])).toEqual(["answered", "other"]);
    expect(ids([answered], [ignored])).toEqual(["answered"]);
    expect(ids([{ ...ignored, handledAtMs: at + 2_000 }, answered], [])).toHaveLength(2);
  });

  test("never deduplicates distinct structured cardIds handled within 15 seconds on the same agent", () => {
    const cardA = makeEntry({
      id: "srv-1:agent-1:card-a:answered",
      cardId: "card-a",
      handledAtMs: 1_700_000_000_000,
      summary: "问题卡 A",
      responseText: "A. 选项一",
    });
    const cardB = makeEntry({
      id: "srv-1:agent-1:card-b:answered",
      cardId: "card-b",
      handledAtMs: 1_700_000_005_000,
      summary: "问题卡 B",
      responseText: "B. 选项二",
    });

    const merged = mergeHostHistoryEntries({
      ledgerEntries: [cardA],
      legacyEntries: [cardB],
    });

    expect(merged.map((e) => e.cardId)).toEqual(["card-b", "card-a"]);
  });

  test("filters by type and searches inside option descriptions, and groups by calendar day, project, or host", () => {
    const nowMs = new Date(2026, 11, 14, 18, 0, 0).getTime();
    const todayQuestion = makeEntry({
      id: "e-today",
      handledAtMs: new Date(2026, 11, 14, 9, 0, 0).getTime(),
      projectKey: "workflow",
      projectLabel: "Workflow",
      hostLabel: "M4",
    });
    const yesterdayDismissed = makeEntry({
      id: "e-yesterday",
      action: "dismissed",
      handledAtMs: new Date(2026, 11, 13, 23, 55, 0).getTime(),
      projectKey: "amio",
      projectLabel: "AMIO",
      serverId: "srv-2",
      hostLabel: "M6",
      questions: undefined,
      title: "已忽略提问",
      responsePreview: "",
      responseText: "",
    });
    const threeDaysAgoReport = makeEntry({
      id: "e-3days",
      kind: "report",
      action: "read",
      handledAtMs: new Date(2026, 11, 11, 12, 0, 0).getTime(),
      projectKey: "workflow",
      projectLabel: "Workflow",
      questions: undefined,
      title: "三天前汇报",
      summary: "3 days ago",
    });
    const earlierError = makeEntry({
      id: "e-earlier",
      kind: "error",
      action: "delegated",
      handledAtMs: new Date(2026, 11, 1, 12, 0, 0).getTime(),
      projectKey: "workflow",
      projectLabel: "Workflow",
      questions: undefined,
      title: "异常交办",
      summary: "network timeout",
    });

    const all = [todayQuestion, yesterdayDismissed, threeDaysAgoReport, earlierError];
    expect(countHistoryTypes(all)).toEqual({
      all: 4,
      questions: 2,
      approvals: 0,
      reports: 1,
      errors: 1,
      dismissed: 1,
    });

    expect(
      filterHistoryEntries(all, { typeFilter: "all", query: "只读决策卡" }).map((e) => e.id),
    ).toEqual(["e-today"]);
    expect(
      filterHistoryEntries(all, { typeFilter: "dismissed", query: "" }).map((e) => e.id),
    ).toEqual(["e-yesterday"]);
    expect(
      filterHistoryEntries(all, { typeFilter: "errors", query: "" }).map((e) => e.id),
    ).toEqual(["e-earlier"]);

    // History MUST retain the last_7_days ("最近 7 天") bucket even though Workspaces folds it into earlier.
    const byTime = groupHistoryEntries(all, "time", nowMs);
    expect(byTime.map((s) => [s.key, s.label, s.items.length])).toEqual([
      ["today", "今天", 1],
      ["yesterday", "昨天", 1],
      ["last_7_days", "最近 7 天", 1],
      ["earlier", "更早", 1],
    ]);

    const byProject = groupHistoryEntries(all, "project", nowMs);
    expect(byProject.map((s) => [s.label, s.items.length])).toEqual([
      ["Workflow", 3],
      ["AMIO", 1],
    ]);

    const byHost = groupHistoryEntries(all, "host", nowMs);
    expect(byHost.map((s) => [s.label, s.items.length])).toEqual([
      ["M4", 3],
      ["M6", 1],
    ]);
  });

  test("recovers full structured options from timeline ask_user_async tool_call and legacy markdown snapshots", () => {
    const snapshot = formatQuestionSnapshotMarkdown({
      questions: sampleQuestions,
      precedingContext: "背景说明",
    });
    const reparsed = parseQuestionsFromHistoryMarkdown(snapshot);
    expect(reparsed?.context).toBe("背景说明");
    expect(reparsed?.questions.length).toBe(2);
    expect(reparsed?.questions[0]!.options.map((o) => [o.letter, o.label, o.recommended])).toEqual([
      ["A", "根治跃升版", true],
      ["B", "稳妥局部版", false],
      ["C", "最小减法", false],
    ]);

    const rows: ProjectedTimelineRow[] = [
      {
        timestamp: "2026-12-14T10:00:00.000Z",
        turnId: "t-1",
        item: {
          type: "tool_call",
          name: "call_mcp_tool",
          mcp: { server: "paseo", tool: "ask_user_async" },
          detail: {
            type: "unknown",
            input: {
              context: "精简上下文",
              questions: [
                {
                  id: "q-route",
                  title: "选择方向？",
                  options: [
                    { label: "方案一", description: "彻底修复", recommended: true },
                    { label: "方案二", description: "保守兼容" },
                  ],
                },
              ],
            },
            output: {
              structuredContent: { cardId: "ask-legacy-1", status: "pending", questionCount: 1 },
            },
          },
        },
      },
      {
        timestamp: "2026-12-14T10:00:05.000Z",
        turnId: "t-1",
        item: { type: "assistant_message", text: "详细分析正文。\n\n❓ 待你回复\n请拍板方向。" },
      },
      {
        timestamp: "2026-12-14T10:01:00.000Z",
        turnId: "t-2",
        item: { type: "user_message", text: "A. 方案一" },
      },
      {
        timestamp: "2026-12-14T10:01:30.000Z",
        turnId: "t-2",
        item: { type: "assistant_message", text: "收到，开始按方案一执行。" },
      },
    ];

    const resolved = resolveHistoryDetailFromTimeline(rows, {
      kind: "structured-question",
      replyAtIso: "2026-12-14T10:00:00.000Z",
      handledAtMs: Date.parse("2026-12-14T10:01:00.000Z"),
      askedPromptText: "",
      cardId: "ask-legacy-1",
    });

    expect(resolved?.matchedOriginal).toBe(true);
    expect(resolved?.recoveredQuestions?.length).toBe(1);
    expect(resolved?.recoveredQuestions?.[0]!.options.map((o) => o.label)).toEqual([
      "方案一",
      "方案二",
    ]);
    expect(resolved?.userReplyText).toBe("A. 方案一");
    expect(resolved?.followUpText).toBe("收到，开始按方案一执行。");
    expect(resolved?.recoveredContext).toContain("详细分析正文");
  });

  test("resolves sidebar empty-to-history and non-empty-to-pending navigation deterministically", () => {
    expect(resolveSidebarTargetView({ isLoading: false, pendingCount: 0 })).toBe("history");
    expect(resolveSidebarTargetView({ isLoading: true, pendingCount: 0 })).toBe("pending");
    expect(resolveSidebarTargetView({ isLoading: false, pendingCount: 2 })).toBe("pending");

    expect(
      resolveEntryParamViewMode({
        viewParam: "auto",
        hasAgentTarget: false,
        isLoading: true,
        pendingCount: 0,
      }),
    ).toEqual({ settled: false, viewMode: null });

    expect(
      resolveEntryParamViewMode({
        viewParam: "auto",
        hasAgentTarget: false,
        isLoading: false,
        pendingCount: 0,
      }),
    ).toEqual({ settled: true, viewMode: "history" });

    expect(
      resolveEntryParamViewMode({
        viewParam: "auto",
        hasAgentTarget: false,
        isLoading: false,
        pendingCount: 1,
      }),
    ).toEqual({ settled: true, viewMode: "pending" });

    expect(
      resolveEntryParamViewMode({
        viewParam: "history",
        hasAgentTarget: true,
        isLoading: false,
        pendingCount: 0,
      }),
    ).toEqual({ settled: true, viewMode: "pending" });
  });
});

test("history finds the marked question before a later unmarked recommendation list", () => {
  const prompt = "1. Release?\nA. Now\nB. Later\n\n❓ 待你回复\nConfirm release.";
  const result = resolveHistoryDetailFromTimeline([
    { timestamp: "2026-01-02T00:00:00Z", item: { type: "assistant_message", text: prompt } },
    { timestamp: "2026-01-02T00:01:00Z", item: { type: "user_message", text: "1A" } },
    { timestamp: "2026-01-02T00:02:00Z", item: { type: "assistant_message", text: "1. 回答\nA. 记录（推荐）\nB. 暂缓" } },
  ], { kind: "text-question", replyAtIso: null, handledAtMs: Date.parse("2026-01-02T00:03:00Z") });
  expect(result?.askedText).toBe(prompt);
  expect(result?.userReplyText).toBe("1A");
});

test("history snapshot formatting, markdown recovery, and ledger normalization deduplicate legacy prefixes", () => {
  const legacyQuestions: ParsedQuestion[] = [
    {
      id: "q-1",
      number: 1,
      title: "1. 确认处理方案",
      multiSelect: false,
      allowCustom: true,
      options: [
        { letter: "A", label: "A. 全链路根修", recommended: true },
        { letter: "B", label: "B. B. 继续用现有方案", recommended: false },
      ],
    },
    {
      id: "q-2",
      number: 2,
      title: "1.0 模式要不要开启？",
      multiSelect: false,
      allowCustom: true,
      options: [
        { letter: "A", label: "A/B test", recommended: false },
        { letter: "B", label: "AI 助手", recommended: false },
      ],
    },
  ];

  const snapshot = formatQuestionSnapshotMarkdown({
    questions: legacyQuestions,
    precedingContext: "",
  });
  expect(snapshot).toContain("**1. 确认处理方案**");
  expect(snapshot).not.toContain("1. 1.");
  expect(snapshot).toContain("- **A.** 全链路根修（推荐）");
  expect(snapshot).toContain("- **B.** 继续用现有方案");
  expect(snapshot).not.toContain("**B.** B.");
  expect(snapshot).toContain("**2. 1.0 模式要不要开启？**");
  expect(snapshot).toContain("- **A.** A/B test");

  const recoveredFromDirtyMarkdown = parseQuestionsFromHistoryMarkdown(
    "**1. 1. 确认处理方案**\n- **A.** A. 全链路根修（推荐）：彻底去重\n- **B.** B. 继续用现有方案",
  );
  expect(recoveredFromDirtyMarkdown?.questions[0]?.title).toBe("确认处理方案");
  expect(recoveredFromDirtyMarkdown?.questions[0]?.options).toEqual([
    { letter: "A", label: "全链路根修", description: "彻底去重", recommended: true },
    { letter: "B", label: "继续用现有方案", recommended: false },
  ]);

  const normalizedRecord = normalizeHistoryLedgerRecord({
    id: "agent-1:card-legacy:answered",
    agentId: "agent-1",
    workspaceId: "ws-1",
    provider: "claude",
    kind: "structured-question",
    action: "answered",
    handledAtMs: 1_700_000_000_000,
    replyAtIso: "2026-12-19T00:00:00.000Z",
    title: "旧记录",
    projectKey: "workflow",
    projectLabel: "Workflow",
    summary: "1. 确认处理方案",
    responsePreview: "B. B. 继续用现有方案",
    responseText: "B. B. 继续用现有方案",
    contextText: "",
    askedPromptText: "",
    questions: legacyQuestions,
    isBot: false,
    scheduleId: null,
  });
  expect(normalizedRecord.summary).toBe("确认处理方案");
  expect(normalizedRecord.responsePreview).toBe("B. 继续用现有方案");
  expect(normalizedRecord.responseText).toBe("B. B. 继续用现有方案");
  expect(normalizedRecord.questions?.[0]?.title).toBe("确认处理方案");
  expect(normalizedRecord.questions?.[0]?.options.map((o) => o.label)).toEqual([
    "全链路根修",
    "继续用现有方案",
  ]);
  expect(normalizedRecord.questions?.[1]?.title).toBe("1.0 模式要不要开启？");
  expect(normalizedRecord.questions?.[1]?.options.map((o) => o.label)).toEqual([
    "A/B test",
    "AI 助手",
  ]);

  const inferred = inferHistoryAnswersFromResponseText([legacyQuestions[0]!], "继续用现有方案");
  expect(inferred["q-1"]).toEqual({ letters: ["B"], customText: "" });
});
