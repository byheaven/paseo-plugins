import { z } from "zod";
import type { AgentTimelineItem } from "@getpaseo/protocol/agent-types";
import { makeMessageContentHash } from "./chat-annotations";
import { extractCardAnswerId } from "./human-reply";
import { isNoReplyText } from "./report-blocks";

export const NO_REPLY_HIDE_TRANSFORMER_ID = "ask-inbox-no-reply-hide";
export const TASK_COMM_TOOL_TRANSFORMER_ID = "ask-inbox-task-comm-tool";
export const TASK_COMM_HANDOFF_TRANSFORMER_ID = "ask-inbox-task-comm-handoff";

export const TASK_COMM_TIMELINE_KIND = "ask-inbox-task-comm";
export const TASK_COMM_TIMELINE_VERSION = 1;

export const taskCommDirectionSchema = z.enum(["incoming", "outgoing", "dispatch", "handoff"]);
export type TaskCommDirection = z.output<typeof taskCommDirectionSchema>;

export const taskCommEventSchema = z.enum([
  "message",
  "finished",
  "errored",
  "permission-required",
  "closed",
  "prompt",
  "create",
  "handoff",
]);
export type TaskCommEvent = z.output<typeof taskCommEventSchema>;

export const taskCommTimelineDataSchema = z.object({
  direction: taskCommDirectionSchema,
  event: taskCommEventSchema,
  status: z.enum(["running", "completed", "failed", "canceled"]).optional(),
  title: z.string(),
  summary: z.string(),
  fullMarkdown: z.string(),
  targetAgentId: z.string().optional(),
  targetServerId: z.string().optional(),
  toolName: z.string().optional(),
  errorText: z.string().optional(),
});

export type TaskCommTimelineData = z.output<typeof taskCommTimelineDataSchema>;

type AssistantTimelineItem = Extract<AgentTimelineItem, { type: "assistant_message" }>;
type ToolCallItem = Extract<AgentTimelineItem, { type: "tool_call" }>;
type UserTimelineItem = Extract<AgentTimelineItem, { type: "user_message" }>;

const HANDOFF_MESSAGE_ID_RE =
  /^(?:smart-router|ask-inbox:(?:error-)?handoff|overview-dispatch|disp-|vpr-)/i;
const HANDOFF_TEXT_PREFIX_RE =
  /^\s*\[(?:限额切模交办|额度受限切模交办|执行出错切模交办|自动切模交办|中断回合核查|配额回血事件|临期余量续泵|系统交办|出错交办|额度交办|项目推进交办|Vision\s*合规\s*PR\s*交办)\]/;
const SEND_AGENT_PROMPT_TOOL_RE = /(?:^|[.:/])send_agent_prompt$/i;
const CREATE_AGENT_TOOL_RE = /(?:^|[.:/])create_agent$/i;
const UUID_TOKEN_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STRUCTURED_AGENT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{7,63}$/;

interface StructuredHandoffIdMeta {
  readonly defaultTitle: string;
  readonly targetAgentId?: string;
}

const SMART_ROUTER_HANDOFF_KIND_TITLES: Readonly<Record<string, string>> = {
  quota: "限额切模交办",
  "rate-limit": "额度受限切模交办",
  blocked: "中断回合核查",
  rebound: "配额回血事件",
  pump: "临期余量续泵",
  error: "执行出错切模交办",
  fault: "执行出错切模交办",
};

function parseHandoffMessageId(messageId: string | null | undefined): StructuredHandoffIdMeta | null {
  if (typeof messageId !== "string" || !HANDOFF_MESSAGE_ID_RE.test(messageId)) return null;
  const parts = messageId.split(":");
  const head = parts[0]?.toLowerCase() ?? "";

  if (head === "ask-inbox" && parts[1]?.toLowerCase() === "error-handoff") {
    const kindOrId = parts[2] ?? "";
    if (kindOrId === "rate-limit" || kindOrId === "fault") {
      const candidateId = parts[3] ?? "";
      return {
        defaultTitle: kindOrId === "rate-limit" ? "额度受限切模交办" : "执行出错切模交办",
        ...(STRUCTURED_AGENT_ID_RE.test(candidateId) ? { targetAgentId: candidateId } : {}),
      };
    }
    return {
      defaultTitle: "切模交办",
      ...(STRUCTURED_AGENT_ID_RE.test(kindOrId) ? { targetAgentId: kindOrId } : {}),
    };
  }

  if (head === "smart-router") {
    const second = parts[1]?.toLowerCase() ?? "";
    const third = parts[2]?.toLowerCase() ?? "";
    if (second === "handoff" && SMART_ROUTER_HANDOFF_KIND_TITLES[third]) {
      const candidateId = parts[3] ?? "";
      return {
        defaultTitle: SMART_ROUTER_HANDOFF_KIND_TITLES[third]!,
        ...(UUID_TOKEN_RE.test(candidateId) ? { targetAgentId: candidateId } : {}),
      };
    }
    if (second === "rebound" || second === "quota-rebound") {
      return { defaultTitle: "配额回血事件" };
    }
    if (second === "surplus-pump" || second === "expiring-pump") {
      return { defaultTitle: "临期余量续泵" };
    }
    if (second === "blocked" || second === "blocked-turn") {
      return { defaultTitle: "中断回合核查" };
    }
    if (second === "bot-handoff") {
      return { defaultTitle: "系统交办" };
    }
    return { defaultTitle: "系统交办" };
  }

  if (/^(?:disp-|overview-dispatch)/i.test(messageId)) {
    return { defaultTitle: "项目推进交办" };
  }
  if (/^vpr-/i.test(messageId)) {
    return { defaultTitle: "Vision 合规 PR 交办" };
  }
  return { defaultTitle: "系统交办" };
}

function compactSingleLine(raw: string, maxLen = 110): string {
  const cleaned = raw
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/^[#>*\-\d.)\s]+/gm, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return "";
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, maxLen - 1)}…`;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function parseJsonObjectMaybe(value: unknown): Record<string, unknown> | null {
  const direct = asRecord(value);
  if (direct) return direct;
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const braceStart = trimmed.indexOf("{");
  const braceEnd = trimmed.lastIndexOf("}");
  if (braceStart < 0 || braceEnd <= braceStart) return null;
  try {
    return asRecord(JSON.parse(trimmed.slice(braceStart, braceEnd + 1)));
  } catch {
    return null;
  }
}

function firstString(obj: Record<string, unknown> | null, keys: readonly string[]): string {
  if (!obj) return "";
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === "string" && val.trim()) return val.trim();
  }
  return "";
}

function stringifyError(err: unknown): string {
  if (typeof err === "string" && err.trim()) return err.trim();
  const obj = asRecord(err);
  if (obj) {
    const msg = firstString(obj, ["message", "error", "reason"]);
    if (msg) return msg;
  }
  return "";
}

function readToolIo(item: ToolCallItem): {
  input: Record<string, unknown> | null;
  output: Record<string, unknown> | null;
} {
  const detail = item.detail as unknown as Record<string, unknown> | undefined;
  const rawInput = detail?.input ?? (item as Record<string, unknown>).input;
  const rawOutput = detail?.output ?? (item as Record<string, unknown>).output;
  return {
    input: parseJsonObjectMaybe(rawInput),
    output: parseJsonObjectMaybe(rawOutput),
  };
}

function isSendAgentPromptTool(item: ToolCallItem): boolean {
  if (item.mcp?.server === "paseo" && item.mcp?.tool === "send_agent_prompt") return true;
  if (item.mcp?.tool === "send_agent_prompt") return true;
  return SEND_AGENT_PROMPT_TOOL_RE.test(item.name.trim());
}

function isCreateAgentTool(item: ToolCallItem): boolean {
  if (item.mcp?.server === "paseo" && item.mcp?.tool === "create_agent") return true;
  if (item.mcp?.tool === "create_agent") return true;
  return CREATE_AGENT_TOOL_RE.test(item.name.trim());
}

function incomingEventLabel(event: TaskCommEvent): string {
  switch (event) {
    case "finished":
      return "任务完成";
    case "errored":
      return "任务出错";
    case "permission-required":
      return "等待审批";
    case "closed":
      return "会话已关闭";
    default:
      return "任务汇报";
  }
}

function extractHandoffTitleAndTarget(
  text: string,
  idMeta: StructuredHandoffIdMeta | null,
): {
  title: string;
  summary: string;
  targetAgentId?: string;
  targetServerId?: string;
} {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const firstLine = lines[0] ?? "";
  const headerTagMatch = /^\[([^\]]+)\]\s*(.*)$/.exec(firstLine);
  const tag = headerTagMatch?.[1]?.trim() || idMeta?.defaultTitle || "系统交办";
  const restOfFirst = headerTagMatch?.[2]?.trim() || "";

  let title = "";
  const titleLine = lines.find((line) =>
    /^(?:[-*]\s*)?(?:会话标题|任务|标题|目标|原任务)\s*[:：]/.test(line),
  );
  if (titleLine) {
    title = titleLine
      .replace(/^(?:[-*]\s*)?(?:会话标题|任务|标题|目标|原任务)\s*[:：]\s*/, "")
      .trim();
  }
  if (!title) title = restOfFirst;
  if (!title) title = tag;
  if (title.length > 48) title = `${title.slice(0, 47)}…`;

  const bodyLines = lines.slice(1).join(" ");
  const summary = compactSingleLine(bodyLines || restOfFirst || firstLine || tag, 100) || tag;

  const explicitAgentMatch =
    /(?:agentId|agent_id|会话\s*ID)[:=：\s"`]+([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[A-Za-z0-9][A-Za-z0-9_-]{7,63})/i.exec(
      text,
    );
  const uuidAgentMatch =
    /(?:^|[\s`"(])agent[:=：\s"`]+([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i.exec(
      text,
    );
  const targetAgentId = idMeta?.targetAgentId || explicitAgentMatch?.[1] || uuidAgentMatch?.[1];
  const serverMatch = /(?:serverId|server_id)[:=：\s"`]+(srv_[A-Za-z0-9_-]+)/i.exec(text);

  return {
    title,
    summary,
    ...(targetAgentId ? { targetAgentId } : {}),
    ...(serverMatch?.[1] ? { targetServerId: serverMatch[1] } : {}),
  };
}

export function transformNoReplyAssistantMessage(
  input: {
    readonly item: AssistantTimelineItem;
    readonly phase: "streaming" | "complete";
  },
  options?: {
    readonly hasAnchoredCard?: (contentHash: string) => boolean;
  },
): { items: [] } | undefined {
  if (input.phase !== "complete") return undefined;
  const text = input.item.text;
  if (!text || !isNoReplyText(text)) return undefined;
  if (options?.hasAnchoredCard) {
    const hash = makeMessageContentHash(text.replace(/\r/g, ""));
    if (options.hasAnchoredCard(hash)) return undefined;
  }
  return { items: [] };
}

export function transformTaskCommToolCall(input: {
  readonly item: ToolCallItem;
  readonly phase: "streaming" | "complete";
}):
  | {
      items: Array<{
        type: "plugin";
        kind: typeof TASK_COMM_TIMELINE_KIND;
        version: typeof TASK_COMM_TIMELINE_VERSION;
        data: TaskCommTimelineData;
      }>;
    }
  | undefined {
  const { item } = input;

  // 1. Incoming agent/task message or status event.
  if (item.agentMessage) {
    const msg = item.agentMessage;
    const title = msg.sender.title?.trim() || "任务汇报";
    const fullMarkdown = msg.text?.trim() || incomingEventLabel(msg.event);
    const summary = compactSingleLine(fullMarkdown, 100) || incomingEventLabel(msg.event);
    return {
      items: [
        {
          type: "plugin",
          kind: TASK_COMM_TIMELINE_KIND,
          version: TASK_COMM_TIMELINE_VERSION,
          data: {
            direction: "incoming",
            event: msg.event,
            status: item.status,
            title,
            summary,
            fullMarkdown,
            targetAgentId: msg.sender.id,
            ...(msg.sender.serverId ? { targetServerId: msg.sender.serverId } : {}),
            toolName: item.name,
          },
        },
      ],
    };
  }

  // 2. Outgoing message sent from Bot/agent to another agent via send_agent_prompt.
  if (isSendAgentPromptTool(item)) {
    const { input: toolIn, output: toolOut } = readToolIo(item);
    const targetAgentId = firstString(toolIn, ["agentId", "agent_id"]) || firstString(toolOut, ["agentId"]);
    const targetServerId = firstString(toolIn, ["serverId", "server_id"]) || firstString(toolOut, ["serverId"]);
    const promptText = firstString(toolIn, ["prompt", "message", "text"]);
    const title =
      firstString(toolOut, ["title", "agentTitle"]) ||
      firstString(toolIn, ["title"]) ||
      (targetAgentId ? `任务 ${targetAgentId.slice(0, 8)}` : "回复任务");
    const errorText = item.status === "failed" ? stringifyError(item.error) : "";
    const summary =
      compactSingleLine(promptText, 100) ||
      (item.status === "running" ? "正在发送指令…" : errorText || "已发送消息");
    const fullMarkdown = promptText || errorText || "已发送消息给目标任务。";

    return {
      items: [
        {
          type: "plugin",
          kind: TASK_COMM_TIMELINE_KIND,
          version: TASK_COMM_TIMELINE_VERSION,
          data: {
            direction: "outgoing",
            event: "prompt",
            status: item.status,
            title,
            summary,
            fullMarkdown,
            ...(targetAgentId ? { targetAgentId } : {}),
            ...(targetServerId ? { targetServerId } : {}),
            toolName: item.name,
            ...(errorText ? { errorText } : {}),
          },
        },
      ],
    };
  }

  // 3. Dispatching a new task via create_agent.
  if (isCreateAgentTool(item)) {
    const { input: toolIn, output: toolOut } = readToolIo(item);
    const targetAgentId = firstString(toolOut, ["agentId", "id"]) || firstString(toolIn, ["agentId"]);
    const targetServerId = firstString(toolOut, ["serverId"]) || firstString(toolIn, ["serverId"]);
    const title =
      firstString(toolIn, ["title"]) ||
      firstString(toolOut, ["title"]) ||
      "派发新任务";
    const initialPrompt = firstString(toolIn, ["initialPrompt", "prompt"]);
    const provider = firstString(toolIn, ["provider"]);
    const errorText = item.status === "failed" ? stringifyError(item.error) : "";
    const summary =
      compactSingleLine(initialPrompt, 100) ||
      (provider ? `使用 ${provider}` : item.status === "running" ? "正在创建任务…" : "已创建新任务");
    const fullParts: string[] = [];
    if (provider) fullParts.push(`**Provider:** \`${provider}\``);
    if (initialPrompt) fullParts.push(initialPrompt);
    const fullMarkdown = fullParts.join("\n\n") || errorText || title;

    return {
      items: [
        {
          type: "plugin",
          kind: TASK_COMM_TIMELINE_KIND,
          version: TASK_COMM_TIMELINE_VERSION,
          data: {
            direction: "dispatch",
            event: "create",
            status: item.status,
            title,
            summary,
            fullMarkdown,
            ...(targetAgentId ? { targetAgentId } : {}),
            ...(targetServerId ? { targetServerId } : {}),
            toolName: item.name,
            ...(errorText ? { errorText } : {}),
          },
        },
      ],
    };
  }

  return undefined;
}

export function transformSystemHandoffUserMessage(input: {
  readonly item: UserTimelineItem;
  readonly phase: "streaming" | "complete";
}):
  | {
      items: Array<{
        type: "plugin";
        kind: typeof TASK_COMM_TIMELINE_KIND;
        version: typeof TASK_COMM_TIMELINE_VERSION;
        data: TaskCommTimelineData;
      }>;
    }
  | undefined {
  const { item } = input;
  // Never intercept ask-inbox settled-card answers.
  if (extractCardAnswerId(item)) return undefined;

  const text = item.text ?? "";
  const idMeta =
    parseHandoffMessageId(item.messageId) ?? parseHandoffMessageId(item.clientMessageId);
  const prefixMatch = HANDOFF_TEXT_PREFIX_RE.test(text);
  if (!idMeta && !prefixMatch) return undefined;

  const parsed = extractHandoffTitleAndTarget(text, idMeta);
  return {
    items: [
      {
        type: "plugin",
        kind: TASK_COMM_TIMELINE_KIND,
        version: TASK_COMM_TIMELINE_VERSION,
        data: {
          direction: "handoff",
          event: "handoff",
          status: "completed",
          title: parsed.title,
          summary: parsed.summary,
          fullMarkdown: text.trim(),
          ...(parsed.targetAgentId ? { targetAgentId: parsed.targetAgentId } : {}),
          ...(parsed.targetServerId ? { targetServerId: parsed.targetServerId } : {}),
        },
      },
    ],
  };
}
