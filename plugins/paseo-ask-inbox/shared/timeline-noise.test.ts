import { describe, expect, test } from "bun:test";
import { anchorRank, CARD_ANSWER_MESSAGE_ID_PREFIX } from "./ask-card";
import { fingerprintString } from "./question-parser";
import { transformAssistantMessageForAnnotations } from "./chat-annotations";
import {
  TASK_COMM_TIMELINE_KIND,
  transformNoReplyAssistantMessage,
  transformSystemHandoffUserMessage,
  transformTaskCommToolCall,
} from "./timeline-noise";

describe("NO_REPLY global hiding", () => {
  test("hides completed bare NO_REPLY and markdown-wrapped NO_REPLY while preserving streaming and prose", () => {
    expect(
      transformNoReplyAssistantMessage({
        item: { type: "assistant_message", text: "NO_REPLY" },
        phase: "complete",
      }),
    ).toEqual({ items: [] });

    expect(
      transformNoReplyAssistantMessage({
        item: { type: "assistant_message", text: "  `NO_REPLY`.\n" },
        phase: "complete",
      }),
    ).toEqual({ items: [] });

    // Streaming phase must never hide partial output.
    expect(
      transformNoReplyAssistantMessage({
        item: { type: "assistant_message", text: "NO_REPLY" },
        phase: "streaming",
      }),
    ).toBeUndefined();

    // Ordinary replies starting with No are untouched.
    expect(
      transformNoReplyAssistantMessage({
        item: { type: "assistant_message", text: "No, keep the current structure." },
        phase: "complete",
      }),
    ).toBeUndefined();

    // Rolling-upgrade safety: if a legacy remote host still anchored a settled card on NO_REPLY, keep it visible.
    expect(
      transformNoReplyAssistantMessage(
        {
          item: { type: "assistant_message", text: "NO_REPLY" },
          phase: "complete",
        },
        { hasAnchoredCard: () => true },
      ),
    ).toBeUndefined();

    // Chat annotations transformer defers bare NO_REPLY to the hiding transformer unless anchored.
    expect(
      transformAssistantMessageForAnnotations({
        item: { type: "assistant_message", text: "NO_REPLY" },
        phase: "complete",
      }),
    ).toBeUndefined();
    expect(
      transformAssistantMessageForAnnotations(
        {
          item: { type: "assistant_message", text: "**NO_REPLY**" },
          phase: "complete",
        },
        { keepNoReplyIf: () => true },
      ),
    ).toBeDefined();
    expect(
      anchorRank({ contentHash: fingerprintString("**NO_REPLY**"), at: "2026-01-01T00:00:00Z" }),
    ).toBe(0);
  });
});

describe("Global task-communication timeline collapsing", () => {
  test("collapses incoming agentMessage reports and errors with target jump metadata", () => {
    const res = transformTaskCommToolCall({
      phase: "complete",
      item: {
        type: "tool_call",
        callId: "paseo-agent-message:1",
        name: "agent_message",
        status: "completed",
        error: null,
        detail: { type: "plain_text", text: "raw" },
        agentMessage: {
          event: "errored",
          sender: { id: "agent-child-1", serverId: "srv-a", title: "QA Walkthrough" },
          text: "Device locked during capture.",
        },
      },
    });
    expect(res?.items).toHaveLength(1);
    expect(res?.items[0]?.kind).toBe(TASK_COMM_TIMELINE_KIND);
    expect(res?.items[0]?.data).toMatchObject({
      direction: "incoming",
      event: "errored",
      title: "QA Walkthrough",
      summary: "Device locked during capture.",
      targetAgentId: "agent-child-1",
      targetServerId: "srv-a",
    });
  });

  test("collapses send_agent_prompt and create_agent while leaving ordinary tool calls untouched", () => {
    const sendRes = transformTaskCommToolCall({
      phase: "complete",
      item: {
        type: "tool_call",
        callId: "call-send-1",
        name: "paseo.send_agent_prompt",
        mcp: { server: "paseo", tool: "send_agent_prompt" },
        status: "completed",
        error: null,
        detail: {
          type: "unknown",
          input: { agentId: "agent-child-2", serverId: "srv-b", prompt: "Continue from step 3." },
          output: { title: "iOS Check" },
        },
      },
    });
    expect(sendRes?.items[0]?.data).toMatchObject({
      direction: "outgoing",
      event: "prompt",
      title: "iOS Check",
      summary: "Continue from step 3.",
      targetAgentId: "agent-child-2",
      targetServerId: "srv-b",
    });

    const createRes = transformTaskCommToolCall({
      phase: "complete",
      item: {
        type: "tool_call",
        callId: "call-create-1",
        name: "paseo.create_agent",
        mcp: { server: "paseo", tool: "create_agent" },
        status: "completed",
        error: null,
        detail: {
          type: "unknown",
          input: {
            title: "Reader Cleanup",
            provider: "claude/claude-opus-5-6",
            initialPrompt: "Archive noise and keep 5 articles.",
          },
          output: JSON.stringify({ agentId: "agent-new-1", serverId: "srv-a" }),
        },
      },
    });
    expect(createRes?.items[0]?.data).toMatchObject({
      direction: "dispatch",
      event: "create",
      title: "Reader Cleanup",
      summary: "Archive noise and keep 5 articles.",
      targetAgentId: "agent-new-1",
      targetServerId: "srv-a",
    });

    // Ordinary shell or ask_user_async calls remain untouched.
    expect(
      transformTaskCommToolCall({
        phase: "complete",
        item: {
          type: "tool_call",
          callId: "call-shell",
          name: "shell",
          status: "completed",
          error: null,
          detail: { type: "shell", command: "ls" },
        },
      }),
    ).toBeUndefined();
  });

  test("collapses system handoff user messages by messageId, clientMessageId, or prefix without touching card answers or normal chat", () => {
    const byMsgId = transformSystemHandoffUserMessage({
      phase: "complete",
      item: {
        type: "user_message",
        messageId: "smart-router:handoff:123",
        text: "[限额切模交办] 每周投资复盘\n原模型额度耗尽，请切换继续。agentId: 11111111-2222-3333-4444-555555555555",
      },
    });
    expect(byMsgId?.items[0]?.data).toMatchObject({
      direction: "handoff",
      event: "handoff",
      title: "每周投资复盘",
      targetAgentId: "11111111-2222-3333-4444-555555555555",
    });

    // Project-overview and Vision PR dispatch messages also collapse cleanly.
    const byDisp = transformSystemHandoffUserMessage({
      phase: "complete",
      item: {
        type: "user_message",
        messageId: "disp-goal-1",
        text: "[项目推进交办] 目标推进\n请开始执行。",
      },
    });
    expect(byDisp?.items[0]?.data).toMatchObject({ direction: "handoff", title: "目标推进" });

    const byVpr = transformSystemHandoffUserMessage({
      phase: "complete",
      item: {
        type: "user_message",
        messageId: "vpr-check-2",
        text: "[Vision 合规 PR 交办] 修正边界\n详情如下。",
      },
    });
    expect(byVpr?.items[0]?.data).toMatchObject({ direction: "handoff", title: "修正边界" });

    // Card answers are NEVER intercepted even if their text starts with a bracket.
    expect(
      transformSystemHandoffUserMessage({
        phase: "complete",
        item: {
          type: "user_message",
          clientMessageId: `${CARD_ANSWER_MESSAGE_ID_PREFIX}ask-1`,
          text: "[限额切模交办] user answer",
        },
      }),
    ).toBeUndefined();

    // Ordinary user messages stay untouched.
    expect(
      transformSystemHandoffUserMessage({
        phase: "complete",
        item: {
          type: "user_message",
          text: "Continue with step 2.",
        },
      }),
    ).toBeUndefined();
  });

  test("derives handoff kind and targetAgentId from structured messageId prefixes, recognizes all tags, extracts 会话标题, and rejects prose false-matches", () => {
    const rateLimitHandoff = transformSystemHandoffUserMessage({
      phase: "complete",
      item: {
        type: "user_message",
        messageId: "ask-inbox:error-handoff:rate-limit:11111111-2222-3333-4444-555555555555:abc123",
        text: "[额度受限切模交办] 以下会话触及模型配额上限\n\n- 会话标题：每周投资复盘\n- 当前状态：agent: running diagnostics",
      },
    });
    expect(rateLimitHandoff?.items[0]?.data).toMatchObject({
      direction: "handoff",
      title: "每周投资复盘",
      targetAgentId: "11111111-2222-3333-4444-555555555555",
    });

    // Without structured messageId, missing tags still collapse and prose "agent: running..." is not captured as targetAgentId.
    for (const [prefix, expectedTitle] of [
      ["[额度受限切模交办]", "额度受限切模交办"],
      ["[中断回合核查]", "中断回合核查"],
      ["[配额回血事件]", "配额回血事件"],
      ["[临期余量续泵]", "临期余量续泵"],
    ] as const) {
      const res = transformSystemHandoffUserMessage({
        phase: "complete",
        item: {
          type: "user_message",
          text: `${prefix}\nStatus note: agent: running background sync`,
        },
      });
      expect(res?.items[0]?.data).toMatchObject({
        direction: "handoff",
        title: expectedTitle,
      });
      expect(res?.items[0]?.data.targetAgentId).toBeUndefined();
    }

    // Structured smart-router handoff prefixes derive fallback titles even if message body omits brackets.
    const reboundById = transformSystemHandoffUserMessage({
      phase: "complete",
      item: {
        type: "user_message",
        messageId: "smart-router:handoff:rebound:2027-01-01",
        text: "Quota pool recovered for primary tier.",
      },
    });
    expect(reboundById?.items[0]?.data).toMatchObject({
      direction: "handoff",
      title: "配额回血事件",
    });
  });
});
