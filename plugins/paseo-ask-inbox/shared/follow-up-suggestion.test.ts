import assert from "node:assert/strict";
import test from "node:test";
import type { ProjectedTimelineRow } from "./types";
import {
  deriveFollowUpTopicTitle,
  extractFollowUpSuggestion,
  extractTurnFollowUpSuggestion,
} from "./follow-up-suggestion";

function assistantRow(
  text: string,
  opts: { turnId?: string; messageId?: string; seqStart?: number; timestamp?: string } = {},
): ProjectedTimelineRow {
  return {
    turnId: opts.turnId ?? "turn-1",
    seqStart: opts.seqStart ?? 2,
    timestamp: opts.timestamp ?? "2026-12-31T01:00:00.000Z",
    item: {
      type: "assistant_message",
      text,
      ...(opts.messageId ? { messageId: opts.messageId } : {}),
    },
  };
}

function userRow(
  text: string,
  opts: {
    turnId?: string;
    messageId?: string;
    clientMessageId?: string;
    seqStart?: number;
    timestamp?: string;
  } = {},
): ProjectedTimelineRow {
  return {
    turnId: opts.turnId ?? "turn-1",
    seqStart: opts.seqStart ?? 1,
    timestamp: opts.timestamp ?? "2026-12-31T00:59:59.000Z",
    item: {
      type: "user_message",
      text,
      ...(opts.messageId ? { messageId: opts.messageId } : {}),
      ...(opts.clientMessageId ? { clientMessageId: opts.clientMessageId } : {}),
    },
  };
}

function toolRow(
  name: string,
  opts: { turnId?: string; seqStart?: number; timestamp?: string } = {},
): ProjectedTimelineRow {
  return {
    turnId: opts.turnId ?? "turn-1",
    seqStart: opts.seqStart ?? 2,
    timestamp: opts.timestamp ?? "2026-12-31T01:00:00.000Z",
    item: {
      type: "tool_call",
      name,
      status: "completed",
      callId: `call-${name}`,
    },
  };
}

test("extractFollowUpSuggestion parses natural Chinese paraphrases, English cues, and cues placed above reply markers", () => {
  const inlineCn = [
    "这里真正被隐含的前提是把同步开销当成了状态机成本。",
    "",
    "**可直接追问 AI**：如果把跨主机状态同步改成单向事件流，哪些现有锁和重试机制可以直接删掉？",
  ].join("\n");
  assert.equal(
    extractFollowUpSuggestion(inlineCn),
    "如果把跨主机状态同步改成单向事件流，哪些现有锁和重试机制可以直接删掉？",
  );

  const blockquoteCn = [
    "从控制论视角看，高频轮询往往会放大系统抖动。",
    "",
    "**升级问法**（可选参考，可直接复制发给 AI）：",
    "> 「请对比事件驱动与按需拉取在当前插件里的延迟和复杂度，并列出最小可逆试点。」",
  ].join("\n");
  assert.equal(
    extractFollowUpSuggestion(blockquoteCn),
    "请对比事件驱动与按需拉取在当前插件里的延迟和复杂度，并列出最小可逆试点。",
  );

  // Natural Chinese paraphrases with intervening words before AI target or 更有杠杆
  const interveningWords = [
    "你可以直接把下面这句发给 AI：",
    "「如果我们把跨模块清理契约写成显式状态机，哪些隐式代理信号可以退役？」",
  ].join("\n");
  assert.equal(
    extractFollowUpSuggestion(interveningWords),
    "如果我们把跨模块清理契约写成显式状态机，哪些隐式代理信号可以退役？",
  );

  const higherLeverageVariant =
    "换个更有杠杆的问法：如果完全去掉定时巡检，哪些异常还能靠事件钩子在 1 秒内发现？";
  assert.equal(
    extractFollowUpSuggestion(higherLeverageVariant),
    "如果完全去掉定时巡检，哪些异常还能靠事件钩子在 1 秒内发现？",
  );

  // Real Flow pattern: cognitive leap cue inside blockquote ABOVE `❓ 待你回复`
  const flowCardReply = [
    "> **一个跨层规律**",
    "> 上游清理得越彻底，下游守卫反而越以为现场出了异常并永久拦住。",
    ">",
    "> 下次排查同类顽疾时，可以直接这样问 AI：",
    "> 「在我的自动化流程里，还有哪些『上游把状态清理得越干净，下游守卫反而把它误判为异常并卡住』的跨模块假设冲突？」",
    "",
    "❓ 待你回复",
    "请在下方卡片选择：是根修自动归档还是只手工清理。",
  ].join("\n");
  assert.equal(
    extractFollowUpSuggestion(flowCardReply),
    "在我的自动化流程里，还有哪些『上游把状态清理得越干净，下游守卫反而把它误判为异常并卡住』的跨模块假设冲突？",
  );

  const englishNext = [
    "Hidden assumption: you are optimizing latency per request instead of total cognitive switches.",
    "",
    "**Higher-leverage follow-up question to ask AI next:**",
    "> \"Which three recurring interruptions in my current workflow cost the most attention, and what single default removes them?\"",
  ].join("\n");
  assert.equal(
    extractFollowUpSuggestion(englishNext),
    "Which three recurring interruptions in my current workflow cost the most attention, and what single default removes them?",
  );
});

test("extractFollowUpSuggestion rejects ordinary Q&A, quoted/numbered decision options, post-marker text, code blocks, and meta-reports", () => {
  assert.equal(
    extractFollowUpSuggestion("`git status` 显示工作区干净，目前在 `main` 分支。"),
    null,
  );

  assert.equal(
    extractFollowUpSuggestion("你希望我先改服务端还是先改客户端？如果需要我可以两个一起看。"),
    null,
  );

  // Plain-text decision prompt with NO explicit ask-AI cue above marker
  assert.equal(
    extractFollowUpSuggestion(
      [
        "1. 选哪套方案？",
        "A. 胶囊填入（推荐）",
        "B. 仅在问答卡加选项",
        "",
        "❓ 待你回复",
        "请选择方案 A 或 B。",
      ].join("\n"),
    ),
    null,
  );

  // Cue placed AFTER `❓ 待你回复` must still be ignored
  assert.equal(
    extractFollowUpSuggestion(
      [
        "结论已整理完毕。",
        "",
        "❓ 待你回复",
        "升级问法：这里在待回复区之后，不应被提取？",
      ].join("\n"),
    ),
    null,
  );

  // Quoted option line or numbered decision line containing cue wording must be rejected (Red-Team #6)
  assert.equal(
    extractFollowUpSuggestion("> A. 可直接问 AI：你希望我先改哪个模块？"),
    null,
  );
  assert.equal(
    extractFollowUpSuggestion("1. 升级问法：请选 A 还是 B？"),
    null,
  );

  // Generic observation phrasing must NOT falsely trigger
  assert.equal(
    extractFollowUpSuggestion("一个值得注意的问题：缓存可能会过期，需要加上版本号。"),
    null,
  );

  // Cue inside fenced code block
  assert.equal(
    extractFollowUpSuggestion(
      [
        "下面是测试样例：",
        "```markdown",
        "**可直接追问 AI**：如果把这个模块删掉会怎样？",
        "```",
        "以上内容仅用于说明格式。",
      ].join("\n"),
    ),
    null,
  );

  // Weekly audit report header
  assert.equal(
    extractFollowUpSuggestion(
      [
        "## 本周提问解剖",
        "- 提问解剖：本周最拉差距的是把架构问题问成了工具选型。",
        "- 常见问题：缺少边界条件。",
      ].join("\n"),
    ),
    null,
  );

  assert.equal(extractFollowUpSuggestion("升级问法：无"), null);
  assert.equal(extractFollowUpSuggestion("可直接追问 AI：const x = 1;"), null);
});

test("extractTurnFollowUpSuggestion coexists with decision-card turns while keeping compaction and turnId pinning strict", () => {
  const validReply = "核心盲区在于反馈延迟。\n\n**升级问法**：如果把验证前移到构建阶段，哪些线上监控可以退役？";
  const entries: ProjectedTimelineRow[] = [
    userRow("讨论下监控成本", { turnId: "turn-1", seqStart: 1 }),
    assistantRow(validReply, { turnId: "turn-1", messageId: "msg-1", seqStart: 2 }),
  ];

  const found = extractTurnFollowUpSuggestion(entries, "turn-1");
  assert.ok(found);
  assert.equal(found.question, "如果把验证前移到构建阶段，哪些线上监控可以退役？");
  assert.equal(found.turnId, "turn-1");
  assert.equal(found.messageId, "msg-1");

  // Exact turnId mismatch must NOT silently fall back to an older turn
  assert.equal(extractTurnFollowUpSuggestion(entries, "turn-2"), null);

  // Decision-card turn WITH explicit cognitive-leap cue ABOVE `❓ 待你回复` now coexists cleanly
  const cardTurnWithLeap = extractTurnFollowUpSuggestion(
    [
      userRow("为什么积压了？", { turnId: "turn-card", seqStart: 1 }),
      toolRow("paseo.ask_user_async", { turnId: "turn-card", seqStart: 2 }),
      assistantRow(`${validReply}\n\n❓ 待你回复\n请在下方卡片选择方案。`, { turnId: "turn-card", seqStart: 3 }),
    ],
    "turn-card",
  );
  assert.equal(cardTurnWithLeap?.question, "如果把验证前移到构建阶段，哪些线上监控可以退役？");

  // Decision-card turn WITHOUT an explicit follow-up cue still produces null
  assert.equal(
    extractTurnFollowUpSuggestion(
      [
        userRow("怎么做？", { turnId: "turn-card-only", seqStart: 1 }),
        toolRow("paseo.ask_user_async", { turnId: "turn-card-only", seqStart: 2 }),
        assistantRow("结论已列明。\n\n❓ 待你回复\n请选择方案 A 或 B。", { turnId: "turn-card-only", seqStart: 3 }),
      ],
      "turn-card-only",
    ),
    null,
  );

  // Trailing non-compaction user message supersedes the turn
  assert.equal(
    extractTurnFollowUpSuggestion(
      [
        ...entries,
        userRow("好的，继续", { turnId: "turn-2", seqStart: 3 }),
      ],
      "turn-1",
    ),
    null,
  );

  // Trailing compaction turn preserves prior turn suggestion
  const withCompaction: ProjectedTimelineRow[] = [
    ...entries,
    userRow("/compact", { turnId: "paseo-idle-compact:1", messageId: "paseo-idle-compact:1", seqStart: 3 }),
    assistantRow("Compacted summary.", { turnId: "paseo-idle-compact:1", seqStart: 4 }),
  ];
  assert.equal(extractTurnFollowUpSuggestion(withCompaction, "paseo-idle-compact:1"), null);
  const preservedLatest = extractTurnFollowUpSuggestion(withCompaction, null);
  assert.equal(preservedLatest?.question, "如果把验证前移到构建阶段，哪些线上监控可以退役？");
});

test("deriveFollowUpTopicTitle creates concise titles from questions", () => {
  assert.equal(
    deriveFollowUpTopicTitle("请对比事件驱动与按需拉取在当前插件里的延迟和复杂度？"),
    "对比事件驱动与按需拉取在当前插件里的延迟和复杂度",
  );
  const longTitle = deriveFollowUpTopicTitle(
    "在我的自动化流程里，还有哪些『上游把状态清理得越干净，下游守卫反而把它误判为异常并卡住』的跨模块假设冲突？",
  );
  assert.ok(longTitle.length <= 36 && longTitle.endsWith("…"));
});

test("extractTurnFollowUpSuggestion retains suggestion across decision-card answers until superseded by a new suggestion or ordinary reply", () => {
  const originalQuestion = "如果把校验前移到构建阶段，哪些线上巡检规则可以直接退役？";
  const replacementQuestion = "如果把并发上限收紧到 2，端到端延迟会怎么变化？";
  const turn1: ProjectedTimelineRow[] = [
    userRow("生成今日巡检汇总", { turnId: "turn-1", seqStart: 1 }),
    toolRow("paseo.ask_user_async", { turnId: "turn-1", seqStart: 2 }),
    assistantRow(
      `核心观察。\n\n> 可选追问（可直接发给 AI 深挖）：\`${originalQuestion}\`\n\n❓ 待你回复\n请在下方卡片选择处理策略。`,
      { turnId: "turn-1", messageId: "msg-1", seqStart: 3 },
    ),
  ];

  // 1. In-flight card-answer turn (Codex/Claude style turnId + ask-inbox:answer clientMessageId)
  const whileCardAnswerRunning: ProjectedTimelineRow[] = [
    ...turn1,
    userRow("A. 按原计划分批发布", {
      turnId: "foreground-turn-2",
      clientMessageId: "ask-inbox:answer:ask-card-1",
      seqStart: 4,
    }),
  ];
  assert.equal(
    extractTurnFollowUpSuggestion(whileCardAnswerRunning, null)?.question,
    originalQuestion,
  );

  // 2. Completed card-answer turn with plain acknowledgement (no new suggestion) preserves Turn 1 suggestion
  const afterCardAnswer: ProjectedTimelineRow[] = [
    ...whileCardAnswerRunning,
    assistantRow("已记下并同步生效。", { turnId: "foreground-turn-2", messageId: "msg-2", seqStart: 5 }),
  ];
  assert.equal(extractTurnFollowUpSuggestion(afterCardAnswer, null)?.question, originalQuestion);

  // 3. Second sequential card answer (ACP-style turnId) without a new suggestion still preserves Turn 1
  const afterSecondCardAnswer: ProjectedTimelineRow[] = [
    ...afterCardAnswer,
    userRow("B. 保持观察", {
      turnId: "acp:ask-inbox:answer:ask-card-2",
      clientMessageId: "ask-inbox:answer:ask-card-2",
      seqStart: 6,
    }),
    assistantRow("好的，保持观察。", {
      turnId: "acp:ask-inbox:answer:ask-card-2",
      messageId: "msg-3",
      seqStart: 7,
    }),
  ];
  assert.equal(
    extractTurnFollowUpSuggestion(afterSecondCardAnswer, null)?.question,
    originalQuestion,
  );

  // 4. Card-answer turn that emits a NEW follow-up suggestion replaces the older suggestion
  const cardAnswerWithNewSuggestion: ProjectedTimelineRow[] = [
    ...whileCardAnswerRunning,
    assistantRow(`已同步。\n\n**升级问法**：${replacementQuestion}`, {
      turnId: "foreground-turn-2",
      messageId: "msg-2b",
      seqStart: 5,
    }),
  ];
  assert.equal(
    extractTurnFollowUpSuggestion(cardAnswerWithNewSuggestion, null)?.question,
    replacementQuestion,
  );

  // 5. Ordinary (non-card) follow-up message after card answer supersedes the preserved suggestion
  const afterOrdinaryMessage: ProjectedTimelineRow[] = [
    ...afterCardAnswer,
    userRow("顺便看下最近的慢查询日志", { turnId: "turn-3", seqStart: 6 }),
  ];
  assert.equal(extractTurnFollowUpSuggestion(afterOrdinaryMessage, null), null);

  const afterOrdinaryReply: ProjectedTimelineRow[] = [
    ...afterOrdinaryMessage,
    assistantRow("近期慢查询数量平稳。", { turnId: "turn-3", messageId: "msg-4", seqStart: 7 }),
  ];
  assert.equal(extractTurnFollowUpSuggestion(afterOrdinaryReply, null), null);
});
