import assert from "node:assert/strict";
import test from "node:test";
import {
  buildNativePermissionAllowResponse,
  resolveNativeAnswerValue,
} from "../client/native-questions";
import {
  buildNativeQuestionItem,
  extractPersistedCodexAsyncQuestions,
  parseNativeQuestionRequest,
} from "./native-questions";
import { fingerprintString } from "./question-parser";

test("parseNativeQuestionRequest strips duplicate option letters and question numbers while keeping anti-cases", () => {
  const questions = parseNativeQuestionRequest({
    id: "req-1",
    kind: "question",
    name: "AskUserQuestion",
    input: {
      questions: [
        {
          id: "q1",
          question: "1. 选择部署方案？",
          options: [
            { label: "A. 灰度发布", description: "先主机 A 后主机 B" },
            { label: "B. B. 直接全量" },
            { label: "Ｃ）全角括号" },
          ],
        },
        {
          id: "q2",
          question: "Q2：确认 1.0 模式开关",
          options: [
            "A/B test",
            "B. 保持关闭",
          ],
        },
        {
          id: "q3",
          question: "1.5x 倍速是否保留？",
          options: [
            { label: "AI 助手" },
            { label: "B." },
          ],
        },
      ],
    },
  });

  assert.equal(questions[0]?.title, "选择部署方案？");
  assert.deepEqual(
    questions[0]?.options.map((o) => [o.letter, o.label]),
    [
      ["A", "灰度发布"],
      ["B", "直接全量"],
      ["C", "全角括号"],
    ],
  );
  assert.equal(questions[1]?.title, "确认 1.0 模式开关");
  assert.deepEqual(
    questions[1]?.options.map((o) => [o.letter, o.label]),
    [
      ["A", "A/B test"],
      ["B", "保持关闭"],
    ],
  );
  assert.equal(questions[2]?.title, "1.5x 倍速是否保留？");
  assert.deepEqual(
    questions[2]?.options.map((o) => [o.letter, o.label]),
    [
      ["A", "AI 助手"],
      ["B", "B."],
    ],
  );
});

test("buildNativePermissionAllowResponse preserves raw upstream question key while emitting clean option labels", () => {
  const item = buildNativeQuestionItem({
    serverId: "srv-1",
    hostLabel: "Host-A",
    agentId: "agent-1",
    workspaceId: "ws-1",
    agentTitle: "Task",
    workspaceTitle: "Repo",
    provider: "claude",
    project: { key: "workflow", label: "Workflow", order: 1 },
    isBot: false,
    scheduleId: null,
    askedAt: 1_700_000_000_000,
    request: {
      id: "perm-1",
      kind: "question",
      name: "AskUserQuestion",
      input: {
        questions: [
          {
            question: "1. 选择部署方案？",
            options: [
              { label: "A. 灰度发布" },
              { label: "B. 直接全量" },
            ],
          },
        ],
      },
    },
  });
  assert.ok(item);
  assert.equal(item.questions[0]?.title, "选择部署方案？");
  assert.equal(item.questions[0]?.options[1]?.label, "直接全量");

  const draft = {
    "0": { letters: ["B"], customText: "", useCustom: false },
  };
  assert.equal(resolveNativeAnswerValue(item.questions[0]!, draft), "直接全量");

  const response = buildNativePermissionAllowResponse(item, draft);
  assert.equal(response.behavior, "allow");
  const updatedAnswers = (response.updatedInput as { answers?: Record<string, string> }).answers;
  assert.equal(updatedAnswers?.["1. 选择部署方案？"], "B. 直接全量");

  // Fingerprint stays anchored to raw un-normalized questions so existing drafts survive upgrade.
  const preUpgradeRawQuestions = [
    {
      id: "0",
      number: 1,
      title: "1. 选择部署方案？",
      options: [
        { letter: "A", label: "A. 灰度发布", recommended: false },
        { letter: "B", label: "B. 直接全量", recommended: false },
      ],
      multiSelect: false,
      allowCustom: true,
    },
  ];
  assert.equal(
    item.fingerprint,
    `native:srv-1:agent-1:perm-1:${fingerprintString(JSON.stringify(preUpgradeRawQuestions))}`,
  );

  // Legacy un-normalized native question object still resolves clean label at answer time.
  const legacyValue = resolveNativeAnswerValue(
    {
      id: "0",
      number: 1,
      title: "1. 旧题",
      options: [{ letter: "B", label: "B. 旧选项", recommended: false }],
      multiSelect: false,
      allowCustom: true,
    },
    draft,
  );
  assert.equal(legacyValue, "旧选项");
});

test("native questions with colliding stripped option labels remain distinguishable for Claude and Codex", () => {
  const claudeItem = buildNativeQuestionItem({
    serverId: "srv-1",
    hostLabel: "Host-A",
    agentId: "agent-1",
    workspaceId: "ws-1",
    agentTitle: "Claude",
    workspaceTitle: "Repo",
    provider: "claude",
    project: { key: "workflow", label: "Workflow", order: 1 },
    isBot: false,
    scheduleId: null,
    askedAt: 1_700_000_000_000,
    request: {
      id: "perm-dup",
      kind: "question",
      name: "AskUserQuestion",
      input: {
        questions: [
          {
            question: "1. 是否允许？",
            options: [
              { label: "A. 允许", description: "仅此一次" },
              { label: "B. 允许", description: "以后全部" },
            ],
          },
        ],
      },
    },
  });
  assert.ok(claudeItem);
  assert.deepEqual(
    claudeItem.questions[0]?.options.map((o) => [o.letter, o.label]),
    [
      ["A", "允许"],
      ["B", "允许"],
    ],
  );

  const pickA = { "0": { letters: ["A"], customText: "", useCustom: false } };
  const pickB = { "0": { letters: ["B"], customText: "", useCustom: false } };
  assert.equal(resolveNativeAnswerValue(claudeItem.questions[0]!, pickA), "A. 允许");
  assert.equal(resolveNativeAnswerValue(claudeItem.questions[0]!, pickB), "B. 允许");

  const resA = buildNativePermissionAllowResponse(claudeItem, pickA);
  const resB = buildNativePermissionAllowResponse(claudeItem, pickB);
  assert.equal(resA.behavior, "allow");
  assert.equal(resB.behavior, "allow");
  assert.equal((resA.updatedInput as { answers?: Record<string, string> }).answers?.["1. 是否允许？"], "A. 允许");
  assert.equal((resB.updatedInput as { answers?: Record<string, string> }).answers?.["1. 是否允许？"], "B. 允许");

  const codexItems = extractPersistedCodexAsyncQuestions({
    serverId: "srv-1",
    hostLabel: "Host-A",
    agentId: "agent-2",
    workspaceId: "ws-1",
    agentTitle: "Codex",
    workspaceTitle: "Repo",
    provider: "codex",
    project: { key: "workflow", label: "Workflow", order: 1 },
    isBot: false,
    scheduleId: null,
    askedAt: 1_700_000_000_000,
    persistence: {
      metadata: {
        asyncQuestions: [
          {
            item: {
              id: "async-dup",
              questions: [
                {
                  title: "1. 是否允许？",
                  options: ["A. 允许", "B. 允许"],
                },
              ],
            },
          },
        ],
      },
    },
  });
  assert.equal(codexItems.length, 1);
  const codexResB = buildNativePermissionAllowResponse(codexItems[0]!, pickB);
  assert.equal(codexResB.behavior, "allow");
  assert.equal((codexResB.updatedInput as { answers?: Record<string, string> }).answers?.["0"], "B. 允许");
});

test("extractPersistedCodexAsyncQuestions normalizes prefixed questions and options", () => {
  const items = extractPersistedCodexAsyncQuestions({
    serverId: "srv-1",
    hostLabel: "Host-A",
    agentId: "agent-1",
    workspaceId: "ws-1",
    agentTitle: "Codex",
    workspaceTitle: "Repo",
    provider: "codex",
    project: { key: "workflow", label: "Workflow", order: 1 },
    isBot: false,
    scheduleId: null,
    askedAt: 1_700_000_000_000,
    persistence: {
      metadata: {
        asyncQuestions: [
          {
            item: {
              id: "async-1",
              questions: [
                {
                  title: "1. 是否立即同步？",
                  options: ["A. 立即同步", "B. 延后处理"],
                },
              ],
            },
          },
        ],
      },
    },
  });

  assert.equal(items.length, 1);
  assert.equal(items[0]?.questions[0]?.title, "是否立即同步？");
  assert.deepEqual(
    items[0]?.questions[0]?.options.map((o) => o.label),
    ["立即同步", "延后处理"],
  );
});

test("native questions reject negated recommendations without changing raw fingerprint", () => {
  const request = {
    id: "perm-rec-neg",
    kind: "question",
    name: "AskUserQuestion",
    input: {
      questions: [
        {
          id: "q-rec",
          question: "1. 选择发布策略",
          options: [
            { label: "A. 灰度发布（推荐）", description: "安全可控" },
            { label: "B. 直接覆盖（不推荐）", description: "不推荐用于生产" },
            { label: "C. Fast path (Recommended)", description: "Recommended approach" },
            { label: "D. Force reset", description: "Not recommended for production" },
          ],
        },
      ],
    },
  };

  const parsed = parseNativeQuestionRequest(request);
  assert.deepEqual(
    parsed[0]?.options.map((o) => [o.letter, o.recommended]),
    [
      ["A", true],
      ["B", false],
      ["C", true],
      ["D", false],
    ],
  );

  // Mixed-version safety (F14): buildNativeQuestionItem keeps fingerprint anchored to pre-display rawQuestions.
  const item = buildNativeQuestionItem({
    serverId: "srv-1",
    hostLabel: "Host-A",
    agentId: "agent-1",
    workspaceId: "ws-1",
    agentTitle: "Task",
    workspaceTitle: "Repo",
    provider: "claude",
    project: { key: "workflow", label: "Workflow", order: 1 },
    isBot: false,
    scheduleId: null,
    askedAt: 1_700_000_000_000,
    request,
  });
  assert.ok(item);
  assert.deepEqual(
    item.questions[0]?.options.map((o) => [o.letter, o.recommended]),
    [
      ["A", true],
      ["B", false],
      ["C", true],
      ["D", false],
    ],
  );
  const legacyRawQuestions = [
    {
      id: "q-rec",
      number: 1,
      title: "1. 选择发布策略",
      options: [
        { letter: "A", label: "A. 灰度发布（推荐）", description: "安全可控", recommended: true },
        { letter: "B", label: "B. 直接覆盖（不推荐）", description: "不推荐用于生产", recommended: true },
        { letter: "C", label: "C. Fast path (Recommended)", description: "Recommended approach", recommended: true },
        { letter: "D", label: "D. Force reset", description: "Not recommended for production", recommended: true },
      ],
      multiSelect: false,
      allowCustom: true,
    },
  ];
  assert.equal(
    item.fingerprint,
    `native:srv-1:agent-1:perm-rec-neg:${fingerprintString(JSON.stringify(legacyRawQuestions))}`,
  );

  // Additional Chinese/English negation and hyphenated positive variants.
  const extraParsed = parseNativeQuestionRequest({
    id: "perm-rec-extra",
    kind: "question",
    name: "AskUserQuestion",
    input: {
      questions: [
        {
          id: "q-extra",
          question: "1. 变体校验",
          options: [
            { label: "A. 稳妥方案", description: "不太推荐高风险路径" },
            { label: "B. 默认方案", description: "非推荐做法" },
            { label: "C. Turbo mode", description: "Highly-recommended for this repo" },
            { label: "D. Unsafe mode", description: "Not-recommended in prod" },
          ],
        },
      ],
    },
  });
  assert.deepEqual(
    extraParsed[0]?.options.map((o) => [o.letter, o.recommended]),
    [
      ["A", false],
      ["B", false],
      ["C", true],
      ["D", false],
    ],
  );
});
