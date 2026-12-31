import assert from "node:assert/strict";
import test from "node:test";
import type { ProjectedTimelineRow } from "./types";
import {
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
  opts: { turnId?: string; messageId?: string; seqStart?: number; timestamp?: string } = {},
): ProjectedTimelineRow {
  return {
    turnId: opts.turnId ?? "turn-1",
    seqStart: opts.seqStart ?? 1,
    timestamp: opts.timestamp ?? "2026-12-31T00:59:59.000Z",
    item: {
      type: "user_message",
      text,
      ...(opts.messageId ? { messageId: opts.messageId } : {}),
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

test("extractFollowUpSuggestion parses natural Chinese and English cognitive-leap cues", () => {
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

  const multiCueTakesLast = [
    "先看个常规方向：后续提问：这个功能什么时候上线？",
    "",
    "不过更本质的杠杆在这里：",
    "下次可以直接问 AI：如果完全不加新配置项，仅靠现有上下文能否自动推导出这个行为？",
  ].join("\n");
  assert.equal(
    extractFollowUpSuggestion(multiCueTakesLast),
    "如果完全不加新配置项，仅靠现有上下文能否自动推导出这个行为？",
  );
});

test("extractFollowUpSuggestion rejects ordinary Q&A, code blocks, decision lists, and meta-reports", () => {
  // Simple factual reply with no cognitive-leap cue
  assert.equal(
    extractFollowUpSuggestion("`git status` 显示工作区干净，目前在 `main` 分支。"),
    null,
  );

  // Ordinary clarifying question asked TO the user (opposite direction)
  assert.equal(
    extractFollowUpSuggestion("你希望我先改服务端还是先改客户端？如果需要我可以两个一起看。"),
    null,
  );

  // Plain-text decision prompt ending with reply marker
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

  // Cue text quoted inside fenced code block (e.g. discussing rules or tests)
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

  // Weekly prompt audit / dissection report header must NOT be misclassified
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

  // Placeholder / empty / code-like payloads rejected
  assert.equal(extractFollowUpSuggestion("升级问法：无"), null);
  assert.equal(extractFollowUpSuggestion("可直接追问 AI：const x = 1;"), null);
});

test("extractTurnFollowUpSuggestion pins exact turnId and excludes decision cards, compaction, and superseded turns", () => {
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
  assert.ok(found.id.length > 0);

  // Exact turnId mismatch must NOT silently fall back to an older turn
  assert.equal(extractTurnFollowUpSuggestion(entries, "turn-2"), null);

  // Turn containing ask_user_async or request_user_input_async tool call must NOT emit a composer suggestion
  assert.equal(
    extractTurnFollowUpSuggestion(
      [
        userRow("怎么做？", { turnId: "turn-card", seqStart: 1 }),
        toolRow("ask_user_async", { turnId: "turn-card", seqStart: 2 }),
        assistantRow(`${validReply}\n\n❓ 待你回复\n请选择方案。`, { turnId: "turn-card", seqStart: 3 }),
      ],
      "turn-card",
    ),
    null,
  );
  assert.equal(
    extractTurnFollowUpSuggestion(
      [
        userRow("怎么做？", { turnId: "turn-native", seqStart: 1 }),
        toolRow("request_user_input_async", { turnId: "turn-native", seqStart: 2 }),
        assistantRow(validReply, { turnId: "turn-native", seqStart: 3 }),
      ],
      "turn-native",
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

  // Trailing compaction turn does NOT supersede the prior turn when queried by its turnId or latest
  const withCompaction: ProjectedTimelineRow[] = [
    ...entries,
    userRow("/compact", { turnId: "paseo-idle-compact:1", messageId: "paseo-idle-compact:1", seqStart: 3 }),
    assistantRow("Compacted summary.", { turnId: "paseo-idle-compact:1", seqStart: 4 }),
  ];
  assert.equal(extractTurnFollowUpSuggestion(withCompaction, "paseo-idle-compact:1"), null);
  const preservedLatest = extractTurnFollowUpSuggestion(withCompaction, null);
  assert.equal(preservedLatest?.question, "如果把验证前移到构建阶段，哪些线上监控可以退役？");
});
