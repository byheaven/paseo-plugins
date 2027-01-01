import { z } from "zod";
import { summarizeShellCommand } from "./shell-command.mjs";
import { formatMcpIdentity, type PermissionMcpIdentity } from "./agent-helpers";
import { isHiddenHelperAgent, residentBot } from "./bot-identity";
import { detectRateLimitStop } from "./rate-limit";
import { antigravityUsageLimit, isAntigravityNoticeForModel, isAntigravityProbeWarning } from "./antigravity-limit";
import { isCyberPolicyErrorCode, isCyberPolicyErrorText } from "./cyber-policy-failover";
import {
  ERROR_RETRY_MESSAGE_PREFIX,
  ERROR_RETRY_METADATA_KEY,
  LEGACY_ERROR_RETRY_MESSAGE_PREFIX,
  LEGACY_ERROR_RETRY_METADATA_KEY,
  hasAnyPendingAskCard,
} from "./route-metadata";
import { isAntigravityProvider } from "./usage-types";

export { ERROR_RETRY_METADATA_KEY, LEGACY_ERROR_RETRY_METADATA_KEY, ERROR_RETRY_MESSAGE_PREFIX };

export const ERROR_RETRY_MAX_ATTEMPTS = 2;
export const ERROR_RETRY_BACKOFF_MS = [15_000, 45_000] as const;
export const ERROR_RETRY_JITTER_MAX_MS = 3_000;
export const ERROR_RETRY_GRACE_MS = 90_000;
export const ERROR_RETRY_SAME_STOP_MS = 10 * 60_000;
export const ERROR_RETRY_LOW_DISK_BYTES = 512 * 1024 * 1024;
export const ERROR_RETRY_WARN_DISK_BYTES = 1024 * 1024 * 1024;

export const ERROR_RETRY_CONTINUATION_PROMPT =
  "[系统自动重试] 上一回合因进程异常退出或瞬时传输中断而中止，会话已重新建立连接。请先结合历史记录与当前磁盘/仓库实际状态确认进度，严格继续未完成步骤——严禁重复已完成的写入、命令、消息发送或外部副作用；如对任何外部副作用状态不确定，请先核实或向用户确认后再执行。请沿用当前对话语言继续。";

export const EMPTY_TURN_RETRY_PROMPT =
  "[系统自动重试] 上一回合未返回正文或工具结果即意外结束（原始消息未重发）。请先核对当前上下文与磁盘最新状态，不要重复已完成的操作，直接继续完成原任务。请沿用当前对话语言继续。";

export const errorRetryCategorySchema = z.enum([
  "process_exit",
  "transport_disconnect",
  "upstream_transient",
  "empty_turn",
  "low_disk",
  "side_effect_blocked",
  "non_retryable",
  "unknown",
]);
export type ErrorRetryCategory = z.output<typeof errorRetryCategorySchema>;

export const activeRetryCategorySchema = z.enum([
  "process_exit",
  "transport_disconnect",
  "upstream_transient",
  "empty_turn",
]);
export type ActiveRetryCategory = z.output<typeof activeRetryCategorySchema>;

export const errorRetryDispositionSchema = z.enum([
  "exhausted",
  "low_disk",
  "side_effect_blocked",
  "non_retryable",
  "handoff_failed",
]);
export type ErrorRetryDisposition = z.output<typeof errorRetryDispositionSchema>;

export const errorRetryAttemptSchema = z.object({
  attempt: z.number().int().min(0).max(10),
  at: z.string().min(1).max(64),
  error: z.string().min(1).max(400),
});
export type ErrorRetryAttemptRecord = z.output<typeof errorRetryAttemptSchema>;

const MAX_BLOCKED_TOOL_LENGTH = 160;

export const errorRetrySummarySchema = z.object({
  disposition: errorRetryDispositionSchema,
  policyReason: z.string().optional(),
  category: errorRetryCategorySchema,
  attempts: z.number().int().min(0).max(10),
  maxAttempts: z.number().int().min(1).max(10),
  blockedTool: z.string().max(MAX_BLOCKED_TOOL_LENGTH).nullable().optional(),
  diskFreeBytes: z.number().nonnegative().nullable().optional(),
  history: z.array(errorRetryAttemptSchema).max(6).default([]),
});
export type ErrorRetrySummary = z.output<typeof errorRetrySummarySchema>;

export const errorRetryStatusSchema = z.enum(["waiting", "retrying"]);
export type ErrorRetryStatus = z.output<typeof errorRetryStatusSchema>;

export const errorRetryStateSchema = z.object({
  jobId: z.string().min(1).max(96),
  stopTurnId: z.string().optional(),
  provider: z.string().min(1).max(96),
  model: z.string().max(128).nullable(),
  runtimeModel: z.string().nullable().optional(),
  category: activeRetryCategorySchema,
  reasonMessage: z.string().min(1).max(600),
  stoppedAt: z.string().min(1).max(64),
  dueAt: z.string().min(1).max(64),
  baseline: z.string().max(64).nullable(),
  attempts: z.number().int().min(0).max(10),
  maxAttempts: z.number().int().min(1).max(10),
  lastSentAt: z.string().max(64).nullable(),
  status: errorRetryStatusSchema,
  statusNote: z.string().max(240).nullable(),
  history: z.array(errorRetryAttemptSchema).max(6).default([]),
});
export type ErrorRetryState = z.output<typeof errorRetryStateSchema>;

export const trackedErrorRetrySchema = z.object({
  agentId: z.string().min(1).max(128),
  workspaceId: z.string().max(128).nullable(),
  title: z.string().max(160),
  state: errorRetryStateSchema,
});
export type TrackedErrorRetryEntry = z.output<typeof trackedErrorRetrySchema>;

export const errorRetrySnapshotSchema = z.object({
  entries: z.array(trackedErrorRetrySchema),
});
export type ErrorRetrySnapshot = z.output<typeof errorRetrySnapshotSchema>;

export type ErrorRetryEligibility =
  | { eligible: true; isBot: boolean }
  | {
      eligible: false;
      reason: "archived" | "hidden_helper" | "background" | "subagent" | "pending_user";
    };

export type ErrorRetryClassification =
  | { retryable: true; category: ActiveRetryCategory; message: string }
  | {
      retryable: false;
      ignore?: boolean;
      isRateLimit?: boolean;
      category: "low_disk" | "non_retryable" | "unknown";
      message: string;
    };

export interface TimelineToolRowLike {
  readonly turnId?: string | null;
  readonly seqEnd?: number;
  readonly item?: {
    readonly type?: string;
    readonly text?: string;
    readonly callId?: string;
    readonly name?: string;
    readonly status?: string;
    readonly mcp?: PermissionMcpIdentity | null;
    readonly detail?: Record<string, unknown> | null;
    readonly metadata?: Record<string, unknown> | null;
  } | null;
}

const LOW_DISK_PATTERNS = [
  /\b(?:ENOSPC|EDQUOT)\b/i,
  /\bdisk\s+quota\b/i,
  /no space left on device/i,
  /disk full/i,
];

const NON_RETRYABLE_CODES =
  /invalid_api_key|authentication_error|permission_error|insufficient_quota|credit_balance_exhausted|billing_error|payment_required|invalid_request_error|context_length_exceeded|not_found_error|model_not_found/i;

const NON_RETRYABLE_PATTERNS = [
  /requires sign-in|sign in with agy|accounts\.google\.com/i,
  /invalid[_ ]api[_ ]key|unauthorized|authentication failed|not authenticated|login required/i,
  /\b(?:http|status|error|api error:?)\s*(?:400|401|402|403|404|422)\b/i,
  /\bpermission denied\b|\bforbidden\b|\baccess denied\b/i,
  /no credits remaining|insufficient[_ ]quota|credit[_ ]balance|payment[_ ]required|\bbilling\b|prepaid|insufficient (?:funds|credits)/i,
  /invalid_request_error|model.*not supported|not supported when using|unknown model/i,
  /context[ _-](?:length|window|size)|(?:prompt|input) is too long|maximum context|too many (?:input )?tokens/i,
  /check paseo'?s executable path|failed to start official|launch arguments must include|minimum version|could not create a windows job object/i,
  /canceled by (?:user|provider)|interrupted by user|\bAbortError\b/i,
];

const PROCESS_EXIT_PATTERNS = [
  /antigravity cli closed output or exited/i,
  /\bprocess exited with code\b/i,
  /\bterminated by signal\b/i,
  /\bexited unexpectedly\b|\bunexpectedly exited\b/i,
  /\bcli process exited\b|\bapp-server exited\b|\bchild process exited\b/i,
];

const TRANSPORT_DISCONNECT_PATTERNS = [
  /antigravity stdin pipe closed/i,
  /failed to (?:write to|read from) antigravity (?:stdin|stdout) pipe/i,
  /antigravity connection is closed/i,
  /acp (?:transport|connection) closed/i,
  /acp turn failed/i,
  /\bconnection closed\b|\btransport closed\b/i,
  /app-server disconnected|codex.*disconnected/i,
  /stream (?:disconnected|closed unexpectedly|aborted|ended unexpectedly|ended before\b)/i,
  /google stream ended before\b/i,
  /\bEPIPE\b|\bbroken pipe\b/i,
  /\bECONNRESET\b|\bETIMEDOUT\b|\bECONNREFUSED\b|\bEAI_AGAIN\b|\bENOTFOUND\b/i,
  /socket hang up|fetch failed|network error|connection reset|tls handshake/i,
];

const UPSTREAM_TRANSIENT_PATTERNS = [
  /\b(?:http|status|error|api error:?)\s*(?:500|502|503|504|520|522|524|529)\b/i,
  /\binternal server error\b|\bbad gateway\b|\bservice unavailable\b|\bgateway timeout\b/i,
  /\boverloaded(?:_error)?\b|\btemporarily unavailable\b|\bserver_error\b/i,
  /upstream.*(?:error|timeout|unavailable|reset)/i,
  /try again (?:later|shortly|in a moment)/i,
];

const EMPTY_TURN_NOTICE_PATTERN = /turn ended without returning text or tool results/i;

const ANTIGRAVITY_PERMANENT_PATTERNS = [
  NON_RETRYABLE_CODES,
  /\b(?:unauthenticated|permission_denied|invalid[_ ]argument|invalid[_ ]request|bad request)\b/i,
  /\b(?:auth(?:entication|orization)?[_ ](?:error|failure|failed|required)|(?:invalid|expired) (?:token|credentials)|token expired)\b/i,
  /\b(?:policy(?:_violation)?|safety filter|quota|credits?|sign[ -]in|log[ -]in|login required)\b/i,
  /(?:^|\b(?:code|status|http)[: ]+)(?:400|401|402|403|422|429)\b/i,
];

const ANTIGRAVITY_TRANSPORT_PATTERN = /\bnetwork issue\b|\bconnecting to the server\b/i;

const ANTIGRAVITY_ENTITY_LOSS =
  /\bNOT_FOUND\s*\(code\s*404\)\s*:\s*Requested entity was not found\b/i;

const ANTIGRAVITY_TRANSIENT_PATTERNS = [
  /^(?:UNAVAILABLE|INTERNAL|DEADLINE_EXCEEDED)\s*\(code\s*5\d\d\)\s*:/im,
  /^(?:agent executor error|failed to construct executor)\s*:/im,
  /model output must contain either output text or tool calls/i,
  /\bplease try again(?: in a minute)?[.!]?$/im,
];

// The provider supplies no separate error tag. Require diagnostic syntax before
// using substring matches intended for structured failures on assistant text.
const DIAGNOSTIC_FORMS = [
  /^(?:[A-Z][A-Z_0-9]+(?:\s*\(code \d+\))?:|[A-Z]+_[A-Z_]+$|E[A-Z]{3,}\b)/,
  /^(?:HTTP|Status|API error|Error)[: ]+\d{3}\b/i,
  /^(?:[\w-]+ ){0,6}(?:error|failure|failed|denied|expired|rejected|blocked):/i,
  /^(?:(?:unexpected|permanent|temporary|fatal|your|the|this) )?(?:auth(?:entication|orization)?|access|login|request|connection|network|transport|session|token|fetch|stream|backend|service|server|upstream|policy|billing|model) (?:was |is |has )?(?:error|failure|failed|denied|expired|timed out|unavailable|disconnected|aborted|rejected|blocked|required|exhausted|violation)(?=$|[:.!,]| (?:by|due to|while|for)\b)/i,
  /^(?:(?:your|the|this) )?(?:request|input|prompt|content) violates .*policy\b/i,
  /^(?:invalid (?:request|argument)|unauthorized|unauthenticated|forbidden|permission denied|something went wrong)\b/i,
  /^(?:error|failed|unable) (?:to )?(?:connect(?:ing)? to the server|construct executor)\b/i,
  /^(?:there was an? (?:network )?(?:issue|error)|sign in with agy|please sign in|out of ai credits)\b/i,
  /^(?:you(?:'ve| have) (?:hit|reached|exhausted)|(?:rate|usage) limit|quota (?:exceeded|exhausted)|no credits remaining|too many requests)\b/i,
  /(?:^|[.,;:] )please try again(?: later| shortly| in a (?:moment|minute))?[.!]?$/i,
];

const RETRY_SIGNALS = [
  ...LOW_DISK_PATTERNS,
  ...PROCESS_EXIT_PATTERNS,
  ...TRANSPORT_DISCONNECT_PATTERNS,
  ...UPSTREAM_TRANSIENT_PATTERNS,
  ANTIGRAVITY_ENTITY_LOSS,
  ANTIGRAVITY_TRANSPORT_PATTERN,
  ...ANTIGRAVITY_TRANSIENT_PATTERNS,
];

const QUOTE_INTRODUCTION =
  /(?:\b(?:example|sample|output|printed|error message|quote)|示例|例子|原文|报错如下|原文如下)\s*[:：]$/i;

function insideCodeFence(prefix: string): boolean {
  let fence = "";
  for (const line of prefix.split("\n")) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line.trimEnd());
    if (!marker) continue;
    if (!fence) fence = marker[1]!;
    else if (marker[1]!.startsWith(fence) && !marker[2]) fence = "";
  }
  return Boolean(fence);
}

export function trailingAntigravityWarning(text: string): string | null {
  // Preserve the prefix for compound notices, including a reset on its own line.
  if (antigravityUsageLimit(text)) return text.trim();
  // agy appends a column-zero line. Preserve indentation and never span lines.
  const closing = text.trimEnd();
  const start = closing.lastIndexOf("\n") + 1;
  const match = /^⚠\ufe0f?[ \t]+([a-zA-Z0-9][^\r\n]*)$/.exec(closing.slice(start));
  if (!match) return null;
  const message = match[1]!;
  const prefix = closing.slice(0, start).trimEnd();
  if (
    QUOTE_INTRODUCTION.test(prefix) ||
    insideCodeFence(prefix) ||
    /[`“”「」『』]|\*\*|\]\(/.test(message) ||
    /^(?:if|when|unless|check|remember|note|example|tip|no error|the error (?:is|message))\b/i.test(message) ||
    /\b(?:issue|error|failure) (?:can|may|might|should|would|could)\b/i.test(message) ||
    /\b(?:has been|was|is|now|issue|error) (?:resolved|fixed|recovered|tracked|documented|expected|an example)\b/i.test(message) ||
    /[,.;] (?:but|however)\b|已(?:解决|修复|恢复|处理|记录)/i.test(message)
  ) return null;
  // Reuse the classifier's signals only at the start of a diagnostic, never
  // when the assistant merely mentions a failure in a longer sentence.
  if (prefix && antigravityUsageLimit(closing.slice(start))) return null;
  const diagnostic = RETRY_SIGNALS.some((pattern) => message.search(pattern) === 0) ||
    DIAGNOSTIC_FORMS.some((pattern) => pattern.test(message));
  return diagnostic ? message : null;
}

const HIGH_RISK_TOOL_NAME_PATTERN =
  /(?:send_agent_prompt|bot_delegate|send_message|slack|feishu|lark|telegram|discord|whatsapp|email|gmail|mail|tweet|publish|webhook|submit_order|place_order|cancel_order|modify_order|create_order|trade|transfer|payment|payout|delete_repo|delete_project|drop_table)/i;

export function isHighRiskShellCommand(command: string): boolean {
  return summarizeShellCommand(command).highRisk;
}

export function buildInterruptedTaskContinuationPrompt(labels: readonly string[]): string {
  const summary = labels.filter(Boolean).slice(0, 3).join("、") || "后台命令";
  return `[系统自动恢复] 上一轮仍在后台运行的命令（${summary}）因运行态闲置回收或服务重启被中止。请先核查当前磁盘与仓库实际状态并排查卡住原因，必要时补充超时或修复死锁后再继续，严禁盲目重复已完成的写入或外部副作用操作；如对任何外部副作用状态不确定，请先核实或向用户确认。请沿用当前对话语言继续。`;
}

const UNSETTLED_TOOL_STATUSES = new Set(["running", "pending", "in_progress"]);

export function parseErrorRetryState(raw: unknown): ErrorRetryState | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const parsed = errorRetryStateSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

export function readAgentErrorRetryState(
  metadata: Readonly<Record<string, unknown>> | null | undefined,
): ErrorRetryState | null {
  if (!metadata) return null;
  return (
    parseErrorRetryState(metadata[ERROR_RETRY_METADATA_KEY]) ??
    parseErrorRetryState(metadata[LEGACY_ERROR_RETRY_METADATA_KEY])
  );
}

export function parseErrorRetrySummary(raw: unknown): ErrorRetrySummary | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const parsed = errorRetrySummarySchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

export function isErrorRetryMessageId(messageId: string | null | undefined): boolean {
  return (
    typeof messageId === "string" &&
    (messageId.startsWith(ERROR_RETRY_MESSAGE_PREFIX) ||
      messageId.startsWith(LEGACY_ERROR_RETRY_MESSAGE_PREFIX))
  );
}

export function buildErrorRetryMessageId(jobId: string, attempt: number): string {
  return `${ERROR_RETRY_MESSAGE_PREFIX}${jobId}:${attempt}`;
}

export function computeRetryJitterMs(agentId: string): number {
  let hash = 2166136261;
  for (let i = 0; i < agentId.length; i += 1) {
    hash ^= agentId.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0) % ERROR_RETRY_JITTER_MAX_MS;
}

export function computeErrorRetryDueAtMs(params: {
  attempts: number;
  agentId: string;
  nowMs: number;
  backoffMs?: readonly number[];
  jitterMaxMs?: number;
}): number {
  const schedule = params.backoffMs ?? ERROR_RETRY_BACKOFF_MS;
  const idx = Math.min(Math.max(0, params.attempts), Math.max(0, schedule.length - 1));
  const base = schedule[idx] ?? ERROR_RETRY_BACKOFF_MS[ERROR_RETRY_BACKOFF_MS.length - 1]!;
  const jitter =
    params.jitterMaxMs === 0
      ? 0
      : computeRetryJitterMs(params.agentId) % (params.jitterMaxMs ?? ERROR_RETRY_JITTER_MAX_MS);
  return params.nowMs + base + jitter;
}

export function selectRetryPrompt(category: ActiveRetryCategory): string {
  return category === "empty_turn" ? EMPTY_TURN_RETRY_PROMPT : ERROR_RETRY_CONTINUATION_PROMPT;
}

export function classifyErrorForRetry(input: {
  outcome:
    | { kind: "completed" }
    | { kind: "failed"; error?: { message?: string; code?: string } | null }
    | { kind: "canceled"; reason?: string };
  provider: string;
  model?: string | null;
  errorMessages: readonly string[];
  noticeMessages: readonly string[];
  closingAssistantText?: string;
  hasAssistantText: boolean;
  hasToolResults: boolean;
  isCompactionTurn?: boolean;
  nowMs: number;
}): ErrorRetryClassification {
  if (input.outcome.kind === "canceled") {
    return {
      retryable: false,
      ignore: true,
      category: "non_retryable",
      message: input.outcome.reason?.trim() || "回合已取消",
    };
  }

  const antigravity = isAntigravityProvider(input.provider);
  let { outcome, errorMessages } = input;
  if (outcome.kind === "completed") {
    const ignored = { retryable: false, ignore: true, category: "non_retryable", message: "" } as const;
    if (!antigravity || input.isCompactionTurn) return ignored;
    const warning = trailingAntigravityWarning(input.closingAssistantText ?? "");
    if (!warning) {
      if (input.hasAssistantText || input.hasToolResults) return ignored;
      const notice = input.noticeMessages.find((msg) => EMPTY_TURN_NOTICE_PATTERN.test(msg));
      return notice
        ? { retryable: true, category: "empty_turn", message: notice.trim().slice(0, 600) }
        : ignored;
    }
    if (antigravityUsageLimit(warning)) {
      if (!isAntigravityNoticeForModel(warning, input.model ?? null, errorMessages)) return ignored;
      return { retryable: false, isRateLimit: true, category: "non_retryable", message: warning };
    }
    // A rejected quota candidate must not get a second chance as a transient transport error.
    if (isAntigravityProbeWarning(input.closingAssistantText ?? "")) return ignored;
    outcome = { kind: "failed", error: { message: warning } };
    errorMessages = [];
  }

  const code = (outcome.error?.code ?? "").trim();
  const primaryMessage = (outcome.error?.message ?? "").trim();
  const candidates = [primaryMessage, ...errorMessages].filter((m) => m.length > 0);
  const combined = candidates.join("\n").trim();
  const display = (primaryMessage || errorMessages[0] || "执行异常中断").slice(0, 600);

  if (input.isCompactionTurn) {
    return { retryable: false, ignore: true, category: "non_retryable", message: display };
  }

  if (
    detectRateLimitStop({
      outcome,
      errorMessages,
      closingAssistantText: "",
      nowMs: input.nowMs,
    })
  ) {
    return { retryable: false, isRateLimit: true, category: "non_retryable", message: display };
  }

  if (
    LOW_DISK_PATTERNS.some((pattern) => pattern.test(combined) || (code && pattern.test(code)))
  ) {
    return { retryable: false, category: "low_disk", message: display };
  }

  if (
    antigravity &&
    ANTIGRAVITY_ENTITY_LOSS.test(combined) &&
    (!NON_RETRYABLE_CODES.test(code) || /^not_found_error$/i.test(code)) &&
    !/model_not_found|unknown model|permission denied|unauthorized|authentication failed/i.test(combined)
  ) {
    return { retryable: true, category: "upstream_transient", message: display };
  }

  if (
    (code && isCyberPolicyErrorCode(code)) ||
    isCyberPolicyErrorText(combined)
  ) {
    return { retryable: false, category: "non_retryable", message: display };
  }

  if (
    (code && NON_RETRYABLE_CODES.test(code)) ||
    (antigravity &&
      ANTIGRAVITY_PERMANENT_PATTERNS.some((pattern) => pattern.test(combined) || pattern.test(code))) ||
    NON_RETRYABLE_PATTERNS.some((pattern) => pattern.test(combined))
  ) {
    return { retryable: false, category: "non_retryable", message: display };
  }

  if (PROCESS_EXIT_PATTERNS.some((pattern) => pattern.test(combined))) {
    return { retryable: true, category: "process_exit", message: display };
  }

  if (
    TRANSPORT_DISCONNECT_PATTERNS.some((pattern) => pattern.test(combined)) ||
    (antigravity && ANTIGRAVITY_TRANSPORT_PATTERN.test(combined))
  ) {
    return { retryable: true, category: "transport_disconnect", message: display };
  }

  if (
    UPSTREAM_TRANSIENT_PATTERNS.some((pattern) => pattern.test(combined)) ||
    (antigravity && ANTIGRAVITY_TRANSIENT_PATTERNS.some((pattern) => pattern.test(combined)))
  ) {
    return { retryable: true, category: "upstream_transient", message: display };
  }

  return { retryable: false, category: "unknown", message: display };
}

const SHELL_TOOLS = new Set(["run_command", "shell", "bash", "exec_command", "shell_command"]);

function highRiskToolLabel(item: NonNullable<TimelineToolRowLike["item"]>): string | null {
  const name = typeof item.name === "string" ? item.name.trim().toLowerCase() : "";
  const action = HIGH_RISK_TOOL_NAME_PATTERN.exec(formatMcpIdentity(item.mcp) || "") ??
    HIGH_RISK_TOOL_NAME_PATTERN.exec(name);
  const detail = item.detail;
  const command = typeof detail?.command === "string" && detail.command.trim()
    ? detail.command : detail?.CommandLine;
  const shell = typeof command === "string" ? summarizeShellCommand(command) : null;
  if (!action && !shell?.highRisk && (shell || !SHELL_TOOLS.has(name))) return null;
  // Both MCP identities and tool names can be supplied by a remote server.
  const tool = action?.[0].toLowerCase() ?? (SHELL_TOOLS.has(name) ? name : "shell");
  return (shell ? tool + ": " + shell.label : tool).slice(0, MAX_BLOCKED_TOOL_LENGTH);
}

function hasKnownShellExitCode(item: NonNullable<TimelineToolRowLike["item"]>): boolean {
  const detail = item.detail && typeof item.detail === "object" ? item.detail : null;
  return typeof detail?.exitCode === "number" && Number.isFinite(detail.exitCode);
}

export function detectUnsettledHighRiskTool(
  entries: readonly TimelineToolRowLike[],
  turnId: string | null,
  closingWarning?: string,
): { blocked: true; toolLabel: string } | { blocked: false } {
  // Untagged tools can belong to the stopped turn. A later untagged user
  // message starts a new turn and cannot settle or hide those tools.
  const firstTagged = turnId ? entries.findIndex(row => row.turnId === turnId) : -1;
  const nextUser = firstTagged < 0 ? -1 : entries.findIndex((row, index) =>
    index > firstTagged && row.item?.type === "user_message" && row.turnId !== turnId);
  const segment = nextUser < 0 ? entries : entries.slice(0, nextUser);
  const scoped = turnId
    ? segment.filter(row => !row.turnId || row.turnId === turnId)
    : segment;

  let lastUserIdx = -1;
  for (let i = scoped.length - 1; i >= 0; i -= 1) {
    if (scoped[i]?.item?.type === "user_message") {
      lastUserIdx = i;
      break;
    }
  }
  const turnRows = lastUserIdx >= 0 ? scoped.slice(lastUserIdx + 1) : scoped;

  const latestByCall = new Map<
    string,
    { item: NonNullable<TimelineToolRowLike["item"]>; rowIndex: number }
  >();
  let latestMeaningfulIndex = -1;

  for (let i = 0; i < turnRows.length; i += 1) {
    const item = turnRows[i]?.item;
    if (!item || typeof item !== "object") continue;
    if (item.type === "tool_call") {
      const key =
        typeof item.callId === "string" && item.callId.trim() ? item.callId.trim() : `idx:${i}`;
      latestByCall.set(key, { item, rowIndex: i });
      latestMeaningfulIndex = i;
    } else if (
      item.type === "assistant_message" &&
      Boolean(item.text?.trim()) &&
      !(closingWarning && item.text === closingWarning) &&
      !item.text?.trimStart().startsWith("[System Error]")
    ) {
      latestMeaningfulIndex = i;
    }
  }

  for (const { item, rowIndex } of latestByCall.values()) {
    const toolLabel = highRiskToolLabel(item);
    if (!toolLabel) continue;
    const status = typeof item.status === "string" ? item.status.toLowerCase() : "";
    if (UNSETTLED_TOOL_STATUSES.has(status)) {
      return { blocked: true, toolLabel };
    }
    const isTailTool = rowIndex === latestMeaningfulIndex;
    if (isTailTool && (status === "failed" || status === "canceled" || status === "cancelled") && !hasKnownShellExitCode(item)) {
      return { blocked: true, toolLabel };
    }
  }

  return { blocked: false };
}

export function hasPendingUserInput(agent: {
  pendingPermissions?: readonly unknown[];
  attentionReason?: string | null;
  metadata?: Record<string, unknown> | null;
}): boolean {
  return Boolean(agent.pendingPermissions?.length) ||
    agent.attentionReason === "permission" ||
    hasAnyPendingAskCard(agent.metadata);
}

export function checkErrorRetryEligibility(input: {
  agent: {
    provider: string;
    cwd?: string | null;
    background?: boolean;
    internal?: boolean;
    archivedAt?: string | null;
    parentAgentId?: string | null;
    pendingPermissions?: readonly unknown[];
    attentionReason?: string | null;
    metadata?: Record<string, unknown> | null;
    labels?: Readonly<Record<string, string>> | null;
  };
  workspaceBackground: boolean;
}): ErrorRetryEligibility {
  const { agent, workspaceBackground } = input;
  if (agent.archivedAt) return { eligible: false, reason: "archived" };
  if (isHiddenHelperAgent(agent)) return { eligible: false, reason: "hidden_helper" };

  const isBot = residentBot(agent) !== null;
  if (!isBot && (agent.background === true || workspaceBackground)) {
    return { eligible: false, reason: "background" };
  }
  if (agent.parentAgentId) return { eligible: false, reason: "subagent" };
  if (hasPendingUserInput(agent)) return { eligible: false, reason: "pending_user" };
  return { eligible: true, isBot };
}

export function formatRetryCountdown(dueAtMs: number, nowMs: number): string {
  const diffSec = Math.ceil((dueAtMs - nowMs) / 1000);
  if (diffSec <= 1) return "即将重试";
  if (diffSec < 60) return `${diffSec}s`;
  const mins = Math.floor(diffSec / 60);
  const remSec = diffSec % 60;
  return remSec > 0 ? `${mins}m${remSec}s` : `${mins}m`;
}

export function formatErrorRetryBadgeLabel(state: ErrorRetryState, nowMs: number): string {
  const nextAttempt = Math.min(state.attempts + 1, state.maxAttempts);
  if (state.status === "retrying") {
    return `正在重试 ${Math.max(1, state.attempts)}/${state.maxAttempts}`;
  }
  const dueMs = Date.parse(state.dueAt);
  const short = Number.isFinite(dueMs) ? formatRetryCountdown(dueMs, nowMs) : "";
  return short
    ? `自动重试 ${nextAttempt}/${state.maxAttempts} · ${short}`
    : `自动重试 ${nextAttempt}/${state.maxAttempts}`;
}

export function formatErrorRetryCategoryLabel(category: ErrorRetryCategory): string {
  switch (category) {
    case "process_exit":
      return "进程异常退出";
    case "transport_disconnect":
      return "连接或管道断开";
    case "upstream_transient":
      return "上游瞬时故障";
    case "empty_turn":
      return "静默空回合";
    case "low_disk":
      return "宿主机磁盘空间不足";
    case "side_effect_blocked":
      return "存在未落盘高风险操作";
    case "non_retryable":
      return "不可自动重试错误";
    default:
      return "未分类错误";
  }
}

export function formatDiskBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "未知";
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${Math.round(bytes / (1024 * 1024))} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}
