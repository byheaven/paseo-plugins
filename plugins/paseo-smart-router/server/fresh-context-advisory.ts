import { createHash } from "node:crypto";
import { appendFile, lstat, mkdir, open, readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import type {
  PluginHandlerContext,
  PluginHookAgent,
  PluginTurnOutcome,
} from "@getpaseo/plugin/server";
import type { AgentTimelineItem, ToolCallDetail } from "@getpaseo/protocol/agent-types";
import {
  extractParentAgentLink,
  PARENT_SERVER_ID_LABEL_KEY,
} from "../shared/agent-helpers";
import { identifyBot, isHiddenHelperAgent } from "../shared/bot-identity";
import { isCompactionTurnId, isCompactionUserMessage } from "../shared/compaction";
import { hasGuardLabel, isEnabledFlag } from "../shared/label-guards";
import { isAntigravityFamily, type ProviderRuntimeMeta } from "../shared/provider-family";
import type { SmartRouterConfig } from "../shared/settings";
import { discoverAntigravityGeminiDirs } from "./agy-schedule-hook";
import {
  isReadOnlyDispatch,
  isReviewDispatch,
  WORKFLOW_ACCESS_LABEL_KEY,
  WORKFLOW_ROLE_LABEL_KEY,
} from "./dispatch-guard";
import { writeFileAtomicExclusive } from "./isolated-home-guard";
import { resolvePaseoHome, resolvePluginDataDir } from "./paths";
import {
  extractExecutedShellCommands,
  isHelpOrVersionArgs,
  type ExtractedShellCommand,
} from "./shell-commands";
import { hasParentAgentSignal, hasScheduleGuardLabel } from "./top-level-role-prompt";

type Paseo = PluginHandlerContext["paseo"];
type AgentHandle = ReturnType<Paseo["agents"]["ref"]>;

export const FRESH_CONTEXT_ADVISORY_OPT_OUT_METADATA_KEY = "smart-router.disableFreshContextAdvisory";
export const FRESH_CONTEXT_ADVISORY_OPT_OUT_LABEL_KEY = "smart-router.disable-fresh-context-advisory";
export const FRESH_CONTEXT_AUDIT_FILENAME = "exit-gates.jsonl";
export const FRESH_CONTEXT_STATE_FILENAME = "fresh-context-advisory-state.json";
export const FRESH_CONTEXT_NOTICE_PREFIX = "fresh-ctx:";

const MAX_TRACKED_SESSIONS = 512;
const MAX_HYDRATE_PAGES = 16;
const MAX_TURN_PAGES = 8;
const TIMELINE_PAGE_LIMIT = 100;
const MAX_RETAINED_CHECKPOINTS = 32;
const MAX_APPEND_FAILURE_RETRIES = 2;
const TRANSCRIPT_CHUNK_BYTES = 256 * 1024;
const MAX_TRANSCRIPT_LINE_BYTES = 4 * 1024 * 1024;
const SAFE_SESSION_ID_RE = /^[a-zA-Z0-9._-]{1,128}$/;
const RSI_TITLE_RE = /^(?:\[RSI\]|RSI:)|autonomous[- ]rsi/i;
const NOTICE_COMPACTION_RE = /^fresh-ctx:(post-compaction|both):p(-?\d+):a(-?\d+)$/;

const POST_COMPACTION_HINT =
  "当前会话在上下文压缩后继续修改代码；建议保持本会话与用户沟通连续，将新的实现或返工派发到干净上下文执行。";
const MULTI_PR_HINT =
  "当前会话已创建多个独立 PR；建议将后续独立 PR 派发到干净执行上下文，避免热会话上下文耦合。";
const COMBINED_FRESH_CONTEXT_HINT =
  "当前会话已历经压缩且创建多个独立 PR；建议保持本会话与用户沟通连续，将新的实现、返工或独立 PR 派发到干净执行上下文。";

const READ_ONLY_ACCESS_VALUES = new Set(["ro", "read-only", "readonly"]);
const REVIEW_ROLE_VALUES = new Set(["verifier", "reviewer", "judge"]);

const UNKNOWN_UNCONDITIONAL_EDIT_TOOL_NAMES = new Set([
  "edit_file",
  "write_file",
  "replace_file_content",
  "multi_replace_file_content",
  "write_to_file",
  "edit",
  "write",
  "apply_patch",
  "notebook_edit",
]);

const STR_REPLACE_EDITOR_TOOL_NAMES = new Set([
  "str_replace_editor",
  "str_replace_based_edit_tool",
]);

const STR_REPLACE_MUTATING_COMMANDS = new Set([
  "str_replace",
  "create",
  "insert",
  "undo_edit",
]);

const UNKNOWN_SHELL_TOOL_NAMES = new Set([
  "run_command",
  "bash",
  "shell",
  "exec_command",
  "execute_command",
  "terminal",
]);

const GIT_GLOBAL_VALUE_FLAGS = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--super-prefix",
  "--config-env",
  "--exec-path",
]);

const GIT_COMMIT_DRY_RUN_FLAGS = new Set([
  "--dry-run",
  "--short",
  "--porcelain",
  "--long",
  "--branch",
  "--null",
  "-z",
  "-h",
  "--help",
  "--version",
]);

const URL_EMITTING_TRAILING_EXES = new Set(["gh", "echo", "printf", "cat"]);

const PR_ALREADY_EXISTS_RE = /\ba pull request for branch\b[\s\S]{0,160}\balready exists\b/i;
const PR_FAILURE_OUTPUT_RE =
  /(?:\bCommand exited with code\s+[1-9]\d*\b|\bpull request create failed\b|\bGraphQL:|\bHTTP [45]\d\d\b)/i;
const STANDALONE_PR_URL_RE =
  /^\s*https?:\/\/([a-zA-Z0-9.-]+)\/([a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+)\/pull\/(\d+)\s*$/gm;
const INLINE_PR_URL_RE =
  /https?:\/\/([a-zA-Z0-9.-]+)\/([a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+)\/pull\/(\d+)(?=$|[\s)'"\],;])/g;

export type FreshContextAdvisoryKind = "post_compaction_edit" | "multi_pr_hot_session";

export type FreshContextAdvisorySource =
  | "paseo_timeline"
  | "antigravity_checkpoint"
  | "paseo_and_checkpoint"
  | "shell_pr_create";

export interface FreshContextExclusionInput {
  readonly title?: string | null;
  readonly firstPromptText?: string | null;
  readonly background?: boolean;
  readonly internal?: boolean;
  readonly parentAgentId?: string | null;
  readonly labels?: Readonly<Record<string, string>> | null;
  readonly metadata?: Readonly<Record<string, unknown>> | null;
}

export interface ShellDeliverySignals {
  readonly hasGitCommit: boolean;
  readonly createdPrKeys: readonly string[];
}

export interface AgyPendingPlannerCall {
  readonly stepIndex: number;
  readonly isDeliveryEdit: boolean;
}

export interface AgyCheckpointRecord {
  readonly stepIndex: number;
  readonly createdAtMs: number | null;
}

export interface AgyTranscriptCursor {
  readonly path: string;
  readonly ino: number;
  readonly offset: number;
  readonly checkpoints: readonly AgyCheckpointRecord[];
  readonly lastCheckpointStep: number;
  readonly lastCheckpointAtMs: number | null;
  readonly sawPlannerResponse: boolean;
  readonly lastTranscriptDeliveryEditStep: number;
  readonly pendingPlannerCalls: readonly AgyPendingPlannerCall[];
}

export interface AgyCheckpointScanResult {
  readonly cursor: AgyTranscriptCursor;
  readonly checkpoints: readonly AgyCheckpointRecord[];
  readonly lastCheckpointStep: number;
  readonly lastCheckpointAtMs: number | null;
  readonly sawPlannerResponse: boolean;
  readonly lastTranscriptDeliveryEditStep: number;
}

export interface FreshContextAdvisoryDeps {
  readonly getConfig: () => SmartRouterConfig;
  readonly isSettingsUsable: () => boolean;
  readonly getProviderMeta?: () => readonly ProviderRuntimeMeta[];
  readonly dataDir?: string;
  readonly paseoHome?: string;
  readonly homeDir?: string;
  readonly resolveAntigravityTranscriptPath?: (params: {
    readonly agentId: string;
    readonly provider: string;
    readonly sessionId: string;
  }) => Promise<string | null> | string | null;
  readonly nowIso?: () => string;
}

interface TimelineRowLike {
  readonly turnId?: string | null;
  readonly seqStart?: number;
  readonly seqEnd?: number;
  readonly timestamp?: string | number | null;
  readonly item?: AgentTimelineItem | null;
}

interface TimelinePageLike {
  readonly epoch?: string;
  readonly entries?: readonly TimelineRowLike[];
  readonly hasOlder?: boolean;
  readonly startCursor?: unknown;
  readonly error?: unknown;
  readonly gap?: boolean;
  readonly staleCursor?: boolean;
}

interface PersistedSessionRecord {
  readonly updatedAtMs: number;
  readonly timelineEpoch: string | null;
  readonly lastSeenSeq: number;
  readonly latestPaseoCompactionSeq: number;
  readonly advisedAfterPaseoCompactionSeq: number;
  readonly lastObservedAgyCheckpointStep: number;
  readonly advisedAfterAgyCheckpointStep: number;
  readonly lastPostCompactionAdvisedEditAtMs: number | null;
  readonly confirmedPrHashes: readonly string[];
  readonly advisedMultiPr: boolean;
  readonly checkedFirstPrompt: boolean;
  readonly excludedByFirstPrompt: boolean;
}

interface SessionAdvisoryState {
  hydrated: boolean;
  updatedAtMs: number;
  timelineEpoch: string | null;
  lastSeenSeq: number;
  latestPaseoCompactionSeq: number;
  advisedAfterPaseoCompactionSeq: number;
  lastObservedAgyCheckpointStep: number;
  advisedAfterAgyCheckpointStep: number;
  lastPostCompactionAdvisedEditAtMs: number | null;
  agyCursor: AgyTranscriptCursor | null;
  confirmedPrHashes: Set<string>;
  advisedMultiPr: boolean;
  excludedByFirstPrompt: boolean;
  checkedFirstPrompt: boolean;
  appendFailureCounts: Map<string, number>;
}

function createEmptySessionState(): SessionAdvisoryState {
  return {
    hydrated: false,
    updatedAtMs: Date.now(),
    timelineEpoch: null,
    lastSeenSeq: 0,
    latestPaseoCompactionSeq: -1,
    advisedAfterPaseoCompactionSeq: -1,
    lastObservedAgyCheckpointStep: -1,
    advisedAfterAgyCheckpointStep: -1,
    lastPostCompactionAdvisedEditAtMs: null,
    agyCursor: null,
    confirmedPrHashes: new Set<string>(),
    advisedMultiPr: false,
    excludedByFirstPrompt: false,
    checkedFirstPrompt: false,
    appendFailureCounts: new Map<string, number>(),
  };
}

function hashOpaque(namespace: string, value: string, len = 24): string {
  return createHash("sha256").update(`${namespace}:${value}`).digest("hex").slice(0, len);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function parseTimestampMs(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return raw > 1e11 ? raw : raw * 1000;
  }
  if (typeof raw === "string" && raw.trim()) {
    const parsed = Date.parse(raw);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function isConfinedWithin(realRoot: string, realCandidate: string): boolean {
  const rel = relative(realRoot, realCandidate);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function hasReadOnlyOrReviewMetadata(metadata: Readonly<Record<string, unknown>> | null | undefined): boolean {
  if (!metadata) return false;
  return (
    hasGuardLabel(
      metadata,
      WORKFLOW_ACCESS_LABEL_KEY,
      (value) => typeof value === "string" && READ_ONLY_ACCESS_VALUES.has(value.trim().toLowerCase()),
    ) ||
    hasGuardLabel(
      metadata,
      WORKFLOW_ROLE_LABEL_KEY,
      (value) => typeof value === "string" && REVIEW_ROLE_VALUES.has(value.trim().toLowerCase()),
    )
  );
}

function hasFreshContextOptOut(session: FreshContextExclusionInput): boolean {
  const meta = session.metadata;
  const labels = session.labels;
  return Boolean(
    isEnabledFlag(meta?.[FRESH_CONTEXT_ADVISORY_OPT_OUT_METADATA_KEY]) ||
      isEnabledFlag(meta?.[FRESH_CONTEXT_ADVISORY_OPT_OUT_LABEL_KEY]) ||
      isEnabledFlag(meta?.["workflow.canary"]) ||
      isEnabledFlag(meta?.["autonomous_rsi"]) ||
      isEnabledFlag(meta?.["autonomous-rsi"]) ||
      hasGuardLabel(labels, FRESH_CONTEXT_ADVISORY_OPT_OUT_LABEL_KEY, isEnabledFlag) ||
      hasGuardLabel(labels, FRESH_CONTEXT_ADVISORY_OPT_OUT_METADATA_KEY, isEnabledFlag) ||
      hasGuardLabel(labels, "workflow.canary", isEnabledFlag) ||
      hasGuardLabel(labels, "autonomous_rsi", isEnabledFlag) ||
      hasGuardLabel(labels, "autonomous-rsi", isEnabledFlag),
  );
}

/**
 * Excludes non-owner sessions (resident/helper/routine/delegated Bots, schedules,
 * hidden/background/internal helpers, attached child sessions, verifiers/read-only
 * dispatches across labels, metadata, title, and first prompt, canaries, and opt-outs).
 */
export function isFreshContextAdvisoryExcluded(session: FreshContextExclusionInput): boolean {
  if (session.background === true || session.internal === true) return true;
  if (isHiddenHelperAgent(session)) return true;
  if (identifyBot(session) !== null) return true;
  if (typeof session.metadata?.["ask-inbox.bot-id"] === "string" && session.metadata["ask-inbox.bot-id"].trim()) {
    return true;
  }
  if (hasParentAgentSignal(session)) return true;
  if (hasGuardLabel(session.labels, PARENT_SERVER_ID_LABEL_KEY)) return true;
  if (extractParentAgentLink(session) !== null) return true;
  if (hasScheduleGuardLabel(session.labels)) return true;
  if (hasFreshContextOptOut(session)) return true;
  if (hasReadOnlyOrReviewMetadata(session.metadata)) return true;
  if (session.title && RSI_TITLE_RE.test(session.title)) return true;
  const promptText = typeof session.firstPromptText === "string" ? session.firstPromptText : "";
  if (isReadOnlyDispatch(session.title, promptText, session.labels)) return true;
  if (isReviewDispatch(session.title ?? null, promptText, session.labels)) return true;
  return false;
}

function unwrapSessionId(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let candidate = trimmed;
  if (trimmed.startsWith("plugin:")) {
    try {
      const parsed = asRecord(JSON.parse(trimmed.slice("plugin:".length)));
      const data = asRecord(parsed?.data);
      if (typeof data?.sessionId !== "string") return null;
      candidate = data.sessionId.trim();
    } catch {
      return null;
    }
  }
  if (
    !SAFE_SESSION_ID_RE.test(candidate) ||
    candidate === "." ||
    candidate === ".." ||
    candidate.includes("..")
  ) {
    return null;
  }
  return candidate;
}

export function extractAntigravitySessionId(agent: {
  readonly persistence?: {
    readonly sessionId?: string | null;
    readonly metadata?: Readonly<Record<string, unknown>> | null;
  } | null;
  readonly runtimeInfo?: { readonly sessionId?: string | null } | null;
}): string | null {
  const providerMeta = asRecord(agent.persistence?.metadata?.pluginProviderPersistence);
  const providerData = asRecord(providerMeta?.data);
  const fromProviderMeta = unwrapSessionId(providerData?.sessionId);
  if (fromProviderMeta) return fromProviderMeta;
  return unwrapSessionId(agent.persistence?.sessionId) ?? unwrapSessionId(agent.runtimeInfo?.sessionId);
}

/**
 * Strips heredoc bodies (including inside double-quoted `$(cat <<'EOF' ... EOF)` subshells)
 * strictly as a fallback when POSIX tokenization fails on prose containing unbalanced quotes
 * or parentheses inside a heredoc body. Never promotes heredoc body contents into commands.
 */
function stripAllHeredocBodiesForFallback(raw: string): string {
  const lines = raw.split(/\r?\n/);
  const out: string[] = [];
  const heredocTokenRe =
    /<<(-?)[ \t]*(?:(['"])([A-Za-z_][A-Za-z0-9_]*)\2|([A-Za-z_][A-Za-z0-9_]*))/g;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const delims: Array<{ stripTabs: boolean; delim: string }> = [];
    heredocTokenRe.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = heredocTokenRe.exec(line)) !== null) {
      delims.push({ stripTabs: m[1] === "-", delim: (m[3] ?? m[4])! });
    }
    if (delims.length === 0) {
      out.push(line);
      continue;
    }
    out.push(line.replace(heredocTokenRe, ""));
    let cursor = i + 1;
    for (const doc of delims) {
      while (cursor < lines.length) {
        const check = doc.stripTabs ? lines[cursor]!.replace(/^\t+/, "") : lines[cursor]!;
        cursor += 1;
        if (check === doc.delim) break;
      }
    }
    i = cursor - 1;
  }
  return out.join("\n");
}

function parseShellCommandsSafe(
  rawCommand: string,
  cwd: string,
  homeDir: string,
): readonly ExtractedShellCommand[] | null {
  const primary = extractExecutedShellCommands(rawCommand, cwd, homeDir);
  if (primary.ok) return primary.commands;
  if (!rawCommand.includes("<<")) return null;
  const fallback = extractExecutedShellCommands(
    stripAllHeredocBodiesForFallback(rawCommand),
    cwd,
    homeDir,
  );
  return fallback.ok ? fallback.commands : null;
}

function isGitCommitDryRunArg(tok: string): boolean {
  if (GIT_COMMIT_DRY_RUN_FLAGS.has(tok)) return true;
  return (
    tok.startsWith("--short=") ||
    tok.startsWith("--porcelain=") ||
    tok.startsWith("--long=") ||
    tok.startsWith("--branch=")
  );
}

function isRealGitCommitCommand(cmd: ExtractedShellCommand): boolean {
  if (cmd.conditional) return false;
  if (cmd.exe.toLowerCase() !== "git") return false;
  if (isHelpOrVersionArgs(cmd.args)) return false;
  let idx = 0;
  while (idx < cmd.args.length) {
    const arg = cmd.args[idx]!;
    if (arg === "--help" || arg === "-h" || arg === "--version") return false;
    if (GIT_GLOBAL_VALUE_FLAGS.has(arg)) {
      idx += 2;
      continue;
    }
    if (arg.startsWith("-")) {
      idx += 1;
      continue;
    }
    if (arg.toLowerCase() !== "commit") return false;
    const tail = cmd.args.slice(idx + 1);
    return !tail.some(isGitCommitDryRunArg);
  }
  return false;
}

function isRealGhPrCreateCommand(cmd: ExtractedShellCommand): boolean {
  if (cmd.conditional) return false;
  if (cmd.exe.toLowerCase() !== "gh") return false;
  if (isHelpOrVersionArgs(cmd.args)) return false;
  if (
    cmd.args.some(
      (tok) =>
        tok === "-h" ||
        tok === "--help" ||
        tok === "--version" ||
        tok === "--dry-run" ||
        tok === "-w" ||
        tok === "--web",
    )
  ) {
    return false;
  }
  return (
    cmd.args.length >= 2 &&
    cmd.args[0]!.toLowerCase() === "pr" &&
    cmd.args[1]!.toLowerCase() === "create"
  );
}

function extractPrUrls(output: string): string[] {
  const collect = (pattern: RegExp): string[] => {
    const found: string[] = [];
    pattern.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = pattern.exec(output)) !== null) {
      const host = m[1]!.toLowerCase();
      const repo = m[2]!.toLowerCase();
      const num = m[3]!;
      found.push(`${host}/${repo}#${num}`);
    }
    return found;
  };
  const standalone = collect(STANDALONE_PR_URL_RE);
  return standalone.length > 0 ? standalone : collect(INLINE_PR_URL_RE);
}

export function detectShellDeliverySignals(
  rawCommand: string,
  options?: {
    readonly output?: string | null;
    readonly exitCode?: number | null;
    readonly status?: string | null;
    readonly error?: unknown;
    readonly cwd?: string;
    readonly homeDir?: string;
  },
): ShellDeliverySignals {
  const empty: ShellDeliverySignals = { hasGitCommit: false, createdPrKeys: [] };
  if (!rawCommand || !rawCommand.trim()) return empty;
  if (options?.status && options.status !== "completed") return empty;
  if (options?.error !== undefined && options.error !== null) return empty;
  if (typeof options?.exitCode === "number" && options.exitCode !== 0) return empty;

  const commands = parseShellCommandsSafe(
    rawCommand,
    options?.cwd ?? "/",
    options?.homeDir ?? "",
  );
  if (!commands || commands.length === 0) return empty;

  const output = typeof options?.output === "string" ? options.output : "";
  const hasMissingNumericExitCode =
    options?.exitCode === undefined || options?.exitCode === null;
  if (hasMissingNumericExitCode && output && PR_FAILURE_OUTPUT_RE.test(output)) {
    return empty;
  }

  const hasGitCommit = commands.some(isRealGitCommitCommand);
  const createIndices: number[] = [];
  for (let i = 0; i < commands.length; i += 1) {
    if (isRealGhPrCreateCommand(commands[i]!)) {
      createIndices.push(i);
    }
  }
  const prCreateCount = createIndices.length;
  if (prCreateCount === 0) {
    return { hasGitCommit, createdPrKeys: [] };
  }

  if (!output || PR_ALREADY_EXISTS_RE.test(output)) {
    return { hasGitCommit, createdPrKeys: [] };
  }

  const allUrls = extractPrUrls(output);
  if (allUrls.length === 0) {
    return { hasGitCommit, createdPrKeys: [] };
  }

  const firstCreateIdx = createIndices[0]!;
  const hasTrailingUrlEmitter = commands.slice(firstCreateIdx + 1).some((cmd) => {
    if (isRealGhPrCreateCommand(cmd)) return false;
    return URL_EMITTING_TRAILING_EXES.has(cmd.exe.toLowerCase());
  });

  if (hasTrailingUrlEmitter) {
    // If another URL-emitting command (e.g. `gh pr view <other>`) ran after `gh pr create`,
    // only accept when every distinct PR URL in stdout matches the exact create count;
    // otherwise fail closed so viewed PRs are never misattributed as created PRs.
    const uniqueAll = Array.from(new Set(allUrls));
    if (uniqueAll.length !== prCreateCount) {
      return { hasGitCommit, createdPrKeys: [] };
    }
    return { hasGitCommit, createdPrKeys: uniqueAll };
  }

  // When a chained shell command runs `gh pr view <old> && gh pr create ...`, take only the
  // trailing K URLs matching the K unconditional `gh pr create` invocations.
  const trailing = allUrls.slice(-prCreateCount);
  const createdPrKeys = Array.from(new Set(trailing));
  return { hasGitCommit, createdPrKeys };
}

function isUnknownEditToolNameAndInput(name: string, input: unknown): boolean {
  const norm = name.trim().toLowerCase();
  if (!norm) return false;
  if (UNKNOWN_UNCONDITIONAL_EDIT_TOOL_NAMES.has(norm)) return true;
  if (STR_REPLACE_EDITOR_TOOL_NAMES.has(norm)) {
    const obj = asRecord(input);
    const sub = typeof obj?.command === "string" ? obj.command.trim().toLowerCase() : "";
    return STR_REPLACE_MUTATING_COMMANDS.has(sub);
  }
  return false;
}

function isAgyPlannerCallDeliveryEdit(
  call: { readonly name?: unknown; readonly args?: unknown },
  homeDir: string,
): boolean {
  const name = typeof call.name === "string" ? call.name.trim().toLowerCase() : "";
  if (!name) return false;
  if (isUnknownEditToolNameAndInput(name, call.args)) return true;
  if (name === "run_command") {
    const args = asRecord(call.args);
    const cmdLine = typeof args?.CommandLine === "string" ? args.CommandLine : "";
    if (!cmdLine.trim()) return false;
    return detectShellDeliverySignals(cmdLine, { status: "completed", homeDir }).hasGitCommit;
  }
  return false;
}

/**
 * Incrementally scans a persisted Antigravity transcript JSONL file in bounded async chunks
 * for completed `CHECKPOINT` steps and post-checkpoint delivery edits.
 * Confined inside `homeDir` after symlink resolution; 100% fail-open on missing, unreadable,
 * or malformed files.
 */
export async function scanAntigravityTranscriptForCheckpoints(
  transcriptPath: string,
  options?: {
    readonly homeDir?: string;
    readonly cursor?: AgyTranscriptCursor | null;
  },
): Promise<AgyCheckpointScanResult | null> {
  if (!transcriptPath || !transcriptPath.trim()) return null;
  const homeDir = resolve(options?.homeDir ?? homedir());
  let realHome: string;
  let realPath: string;
  let fileStat: Awaited<ReturnType<typeof stat>>;
  try {
    await lstat(transcriptPath);
    realHome = await realpath(homeDir).catch(() => homeDir);
    realPath = await realpath(transcriptPath);
    if (!isConfinedWithin(realHome, realPath)) return null;
    fileStat = await stat(realPath);
    if (!fileStat.isFile()) return null;
  } catch {
    return null;
  }

  const prev = options?.cursor;
  const reset =
    !prev || prev.path !== realPath || prev.ino !== fileStat.ino || fileStat.size < prev.offset;
  let offset = reset ? 0 : prev.offset;
  let committedOffset = offset;
  const checkpoints: AgyCheckpointRecord[] = reset ? [] : [...prev.checkpoints];
  let lastCheckpointStep = reset ? -1 : prev.lastCheckpointStep;
  let lastCheckpointAtMs = reset ? null : prev.lastCheckpointAtMs;
  let sawPlannerResponse = reset ? false : prev.sawPlannerResponse;
  let lastTranscriptDeliveryEditStep = reset ? -1 : prev.lastTranscriptDeliveryEditStep;
  const pendingPlannerCalls: AgyPendingPlannerCall[] = reset
    ? []
    : [...prev.pendingPlannerCalls];

  const processLine = (line: string) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    if (
      !trimmed.includes('"CHECKPOINT"') &&
      !trimmed.includes('"PLANNER_RESPONSE"') &&
      !trimmed.includes('"GENERIC"')
    ) {
      return;
    }
    let parsed: Record<string, unknown> | null;
    try {
      parsed = asRecord(JSON.parse(trimmed));
    } catch {
      return;
    }
    if (!parsed) return;
    const stepType = parsed.type;
    const stepIndex =
      typeof parsed.step_index === "number" && Number.isFinite(parsed.step_index)
        ? parsed.step_index
        : null;

    if (stepType === "CHECKPOINT" && parsed.status === "DONE" && stepIndex !== null) {
      const createdAtMs = parseTimestampMs(parsed.created_at);
      if (stepIndex > lastCheckpointStep) {
        lastCheckpointStep = stepIndex;
        lastCheckpointAtMs = createdAtMs;
        checkpoints.push({ stepIndex, createdAtMs });
        if (checkpoints.length > MAX_RETAINED_CHECKPOINTS) {
          checkpoints.splice(0, checkpoints.length - MAX_RETAINED_CHECKPOINTS);
        }
      }
      pendingPlannerCalls.length = 0;
      return;
    }

    if (stepType === "PLANNER_RESPONSE") {
      sawPlannerResponse = true;
      pendingPlannerCalls.length = 0;
      const toolCalls = Array.isArray(parsed.tool_calls) ? parsed.tool_calls : [];
      if (stepIndex !== null && toolCalls.length > 0) {
        for (const rawCall of toolCalls) {
          const callObj = asRecord(rawCall);
          if (!callObj) continue;
          pendingPlannerCalls.push({
            stepIndex,
            isDeliveryEdit: isAgyPlannerCallDeliveryEdit(callObj, homeDir),
          });
        }
      }
      return;
    }

    if (stepType === "GENERIC" && pendingPlannerCalls.length > 0) {
      const matched = pendingPlannerCalls.shift()!;
      if (!matched.isDeliveryEdit) return;
      const statusOk = parsed.status === "DONE";
      const exitOk =
        parsed.exit_code === undefined ||
        parsed.exit_code === null ||
        (typeof parsed.exit_code === "number" && parsed.exit_code === 0);
      if (statusOk && exitOk && matched.stepIndex > lastTranscriptDeliveryEditStep) {
        lastTranscriptDeliveryEditStep = matched.stepIndex;
      }
    }
  };

  if (fileStat.size > offset) {
    let fh: Awaited<ReturnType<typeof open>> | null = null;
    try {
      fh = await open(realPath, "r");
      const buf = Buffer.allocUnsafe(TRANSCRIPT_CHUNK_BYTES);
      let carry = "";
      while (offset < fileStat.size) {
        const toRead = Math.min(TRANSCRIPT_CHUNK_BYTES, fileStat.size - offset);
        const { bytesRead } = await fh.read(buf, 0, toRead, offset);
        if (bytesRead <= 0) break;
        const slice = buf.subarray(0, bytesRead);
        const lastNl = slice.lastIndexOf(0x0a);
        if (lastNl < 0) {
          if (carry.length + bytesRead > MAX_TRANSCRIPT_LINE_BYTES) {
            carry = "";
            offset += bytesRead;
            committedOffset = offset;
          } else {
            carry += slice.toString("utf8");
            offset += bytesRead;
          }
          continue;
        }
        const text = carry + slice.subarray(0, lastNl + 1).toString("utf8");
        carry = slice.subarray(lastNl + 1).toString("utf8");
        committedOffset = offset + lastNl + 1;
        offset += bytesRead;
        for (const line of text.split("\n")) {
          processLine(line);
        }
      }
      if (carry.trim().length > 0) {
        processLine(carry);
      }
    } catch {
      return null;
    } finally {
      if (fh) await fh.close().catch(() => {});
    }
  }

  const nextCursor: AgyTranscriptCursor = {
    path: realPath,
    ino: fileStat.ino,
    offset: committedOffset,
    checkpoints,
    lastCheckpointStep,
    lastCheckpointAtMs,
    sawPlannerResponse,
    lastTranscriptDeliveryEditStep,
    pendingPlannerCalls,
  };
  return {
    cursor: nextCursor,
    checkpoints,
    lastCheckpointStep,
    lastCheckpointAtMs,
    sawPlannerResponse,
    lastTranscriptDeliveryEditStep,
  };
}

function extractUnknownShellArgs(item: {
  readonly name: string;
  readonly mcp?: unknown;
  readonly detail: ToolCallDetail;
}): { readonly command: string; readonly output: string; readonly exitCode: number | null; readonly cwd?: string } | null {
  if (item.mcp) return null;
  if (item.detail.type === "shell") {
    return {
      command: item.detail.command ?? "",
      output: item.detail.output ?? "",
      exitCode: item.detail.exitCode ?? null,
      cwd: item.detail.cwd,
    };
  }
  if (item.detail.type !== "unknown") return null;
  if (!UNKNOWN_SHELL_TOOL_NAMES.has(item.name.trim().toLowerCase())) return null;
  const inputObj = asRecord(item.detail.input);
  const command =
    (typeof inputObj?.CommandLine === "string" && inputObj.CommandLine) ||
    (typeof inputObj?.command === "string" && inputObj.command) ||
    (typeof inputObj?.cmd === "string" && inputObj.cmd) ||
    "";
  if (!command.trim()) return null;
  let output = "";
  let exitCode: number | null = null;
  if (typeof item.detail.output === "string") {
    output = item.detail.output;
  } else {
    const outObj = asRecord(item.detail.output);
    if (outObj) {
      if (typeof outObj.stdout === "string") output = outObj.stdout;
      else if (typeof outObj.output === "string") output = outObj.output;
      else if (typeof outObj.content === "string") output = outObj.content;
      if (typeof outObj.exitCode === "number") exitCode = outObj.exitCode;
      else if (typeof outObj.exit_code === "number") exitCode = outObj.exit_code;
    }
  }
  const cwd = typeof inputObj?.cwd === "string" ? inputObj.cwd : undefined;
  return { command, output, exitCode, cwd };
}

function isSucceededEditOrWriteToolCall(item: Extract<AgentTimelineItem, { type: "tool_call" }>): boolean {
  if (item.status !== "completed" || item.error != null) return false;
  if (item.detail.type === "edit" || item.detail.type === "write") return true;
  if (item.detail.type === "unknown" && !item.mcp) {
    return isUnknownEditToolNameAndInput(item.name, item.detail.input);
  }
  return false;
}

function parseExistingNoticeItem(
  item: AgentTimelineItem | null | undefined,
  state: SessionAdvisoryState,
): void {
  if (!item || item.type !== "plugin" || item.kind !== "prompt-guard") return;
  const id = typeof item.id === "string" ? item.id : "";
  if (!id.startsWith(FRESH_CONTEXT_NOTICE_PREFIX)) return;
  if (id === `${FRESH_CONTEXT_NOTICE_PREFIX}multi-pr`) {
    state.advisedMultiPr = true;
    return;
  }
  const match = NOTICE_COMPACTION_RE.exec(id);
  if (!match) return;
  const kind = match[1]!;
  const pSeq = Number(match[2]);
  const aStep = Number(match[3]);
  if (Number.isFinite(pSeq) && pSeq > state.advisedAfterPaseoCompactionSeq) {
    state.advisedAfterPaseoCompactionSeq = pSeq;
  }
  if (Number.isFinite(aStep) && aStep > state.advisedAfterAgyCheckpointStep) {
    state.advisedAfterAgyCheckpointStep = aStep;
  }
  if (kind === "both") {
    state.advisedMultiPr = true;
  }
}

function extractFirstPromptText(rows: readonly TimelineRowLike[]): string | null {
  for (const row of rows) {
    const item = row.item;
    if (!item) continue;
    if (item.type === "user_message" && typeof item.text === "string" && item.text.trim()) {
      return item.text;
    }
    if (
      item.type === "tool_call" &&
      item.agentMessage &&
      item.agentMessage.event === "message" &&
      typeof item.agentMessage.text === "string" &&
      item.agentMessage.text.trim()
    ) {
      return item.agentMessage.text;
    }
  }
  return null;
}

function rowSequence(row: TimelineRowLike, fallback: number): number {
  if (typeof row.seqEnd === "number" && Number.isFinite(row.seqEnd)) return row.seqEnd;
  if (typeof row.seqStart === "number" && Number.isFinite(row.seqStart)) return row.seqStart;
  return fallback;
}

function numericRowSeq(row: TimelineRowLike): number | null {
  if (typeof row.seqEnd === "number" && Number.isFinite(row.seqEnd)) return row.seqEnd;
  if (typeof row.seqStart === "number" && Number.isFinite(row.seqStart)) return row.seqStart;
  return null;
}

/**
 * Checks whether a turn's `/compact` user message / `paseo-idle-compact:` turn actually
 * succeeded rather than failing or aborting without completing compaction.
 */
function isValidatedCompactionCommandTurn(turnRows: readonly TimelineRowLike[]): boolean {
  let hasCompactionTrigger = false;
  let hasCompletedCompactionItem = false;
  let hasIncompleteCompactionItem = false;
  let hasError = false;
  let hasAssistantOrSuccessReply = false;

  for (const row of turnRows) {
    const item = row.item;
    if (!item) continue;
    if (isCompactionUserMessage(item) || isCompactionTurnId(row.turnId)) {
      hasCompactionTrigger = true;
    }
    if (item.type === "compaction") {
      if (item.status === "completed") hasCompletedCompactionItem = true;
      else hasIncompleteCompactionItem = true;
    } else if (item.type === "error") {
      hasError = true;
    } else if (item.type === "notification") {
      if (item.level === "error") hasError = true;
      else hasAssistantOrSuccessReply = true;
    } else if (item.type === "assistant_message" && typeof item.text === "string" && item.text.trim()) {
      hasAssistantOrSuccessReply = true;
    }
  }

  if (!hasCompactionTrigger) return false;
  if (hasCompletedCompactionItem) return true;
  if (hasError || hasIncompleteCompactionItem) return false;
  return hasAssistantOrSuccessReply;
}

function parsePersistedRecord(raw: unknown): PersistedSessionRecord | null {
  const obj = asRecord(raw);
  if (!obj) return null;
  const num = (k: string, fallback: number) =>
    typeof obj[k] === "number" && Number.isFinite(obj[k]) ? (obj[k] as number) : fallback;
  const confirmedPrHashes = Array.isArray(obj.confirmedPrHashes)
    ? obj.confirmedPrHashes.filter((x): x is string => typeof x === "string" && x.length > 0 && x.length <= 64).slice(0, 64)
    : [];
  const lastEditMs =
    typeof obj.lastPostCompactionAdvisedEditAtMs === "number" &&
    Number.isFinite(obj.lastPostCompactionAdvisedEditAtMs)
      ? obj.lastPostCompactionAdvisedEditAtMs
      : null;
  return {
    updatedAtMs: num("updatedAtMs", 0),
    timelineEpoch: typeof obj.timelineEpoch === "string" ? obj.timelineEpoch : null,
    lastSeenSeq: Math.max(0, num("lastSeenSeq", 0)),
    latestPaseoCompactionSeq: num("latestPaseoCompactionSeq", -1),
    advisedAfterPaseoCompactionSeq: num("advisedAfterPaseoCompactionSeq", -1),
    lastObservedAgyCheckpointStep: num("lastObservedAgyCheckpointStep", -1),
    advisedAfterAgyCheckpointStep: num("advisedAfterAgyCheckpointStep", -1),
    lastPostCompactionAdvisedEditAtMs: lastEditMs,
    confirmedPrHashes,
    advisedMultiPr: obj.advisedMultiPr === true,
    checkedFirstPrompt: obj.checkedFirstPrompt === true || obj.excludedByFirstPrompt === true,
    excludedByFirstPrompt: obj.excludedByFirstPrompt === true,
  };
}

export class FreshContextAdvisoryCoordinator {
  private readonly dataDir: string;
  private readonly paseoHome: string;
  private readonly homeDir: string;
  private readonly sessions = new Map<string, SessionAdvisoryState>();
  private readonly persistedRecords = new Map<string, PersistedSessionRecord>();
  private readonly chains = new Map<string, Promise<void>>();
  private stateLoaded = false;
  private stateLoadPromise: Promise<void> | null = null;
  private persistChain: Promise<void> = Promise.resolve();
  private disposed = false;

  constructor(private readonly deps: FreshContextAdvisoryDeps) {
    this.paseoHome = resolve(deps.paseoHome ?? resolvePaseoHome());
    this.dataDir = resolve(deps.dataDir ?? resolvePluginDataDir());
    this.homeDir = resolve(deps.homeDir ?? homedir());
  }

  private getStateFilePath(): string {
    return join(this.dataDir, FRESH_CONTEXT_STATE_FILENAME);
  }

  private isEnabled(): boolean {
    return (
      !this.disposed &&
      this.deps.isSettingsUsable() &&
      this.deps.getConfig().policy.freshContextAdvisory === true
    );
  }

  private async ensureStateLoaded(): Promise<void> {
    if (this.stateLoaded || this.disposed) return;
    if (!this.stateLoadPromise) {
      this.stateLoadPromise = (async () => {
        try {
          const raw = await readFile(this.getStateFilePath(), "utf8");
          const doc = asRecord(JSON.parse(raw));
          const entries = asRecord(doc?.sessions);
          if (entries) {
            for (const [key, val] of Object.entries(entries)) {
              if (!/^[0-9a-f]{16,32}$/.test(key)) continue;
              const rec = parsePersistedRecord(val);
              if (rec) this.persistedRecords.set(key, rec);
            }
          }
        } catch {
          // Missing or corrupt state file: fail open cleanly.
        } finally {
          this.stateLoaded = true;
        }
      })();
    }
    await this.stateLoadPromise;
  }

  private savePersistedState(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    const next = this.persistChain.then(async () => {
      if (this.disposed) return;
      // Enforce LRU bound by updatedAtMs.
      if (this.persistedRecords.size > MAX_TRACKED_SESSIONS) {
        const sorted = Array.from(this.persistedRecords.entries()).sort(
          (a, b) => a[1].updatedAtMs - b[1].updatedAtMs,
        );
        const dropCount = sorted.length - MAX_TRACKED_SESSIONS;
        for (let i = 0; i < dropCount; i += 1) {
          this.persistedRecords.delete(sorted[i]![0]);
        }
      }
      const payload = {
        version: 1,
        sessions: Object.fromEntries(this.persistedRecords.entries()),
      };
      try {
        await mkdir(this.dataDir, { recursive: true, mode: 0o700 });
        await writeFileAtomicExclusive(
          this.getStateFilePath(),
          `${JSON.stringify(payload)}\n`,
          0o600,
        );
      } catch {
        // Strictly non-blocking: never fail on state write errors.
      }
    });
    this.persistChain = next.then(
      () => {},
      () => {},
    );
    return next;
  }

  private syncStateToPersistedMap(agentId: string, state: SessionAdvisoryState): void {
    const key = hashOpaque("sr-agent-v1", agentId);
    state.updatedAtMs = Date.now();
    this.persistedRecords.set(key, {
      updatedAtMs: state.updatedAtMs,
      timelineEpoch: state.timelineEpoch,
      lastSeenSeq: state.lastSeenSeq,
      latestPaseoCompactionSeq: state.latestPaseoCompactionSeq,
      advisedAfterPaseoCompactionSeq: state.advisedAfterPaseoCompactionSeq,
      lastObservedAgyCheckpointStep: state.lastObservedAgyCheckpointStep,
      advisedAfterAgyCheckpointStep: state.advisedAfterAgyCheckpointStep,
      lastPostCompactionAdvisedEditAtMs: state.lastPostCompactionAdvisedEditAtMs,
      confirmedPrHashes: Array.from(state.confirmedPrHashes).slice(0, 64),
      advisedMultiPr: state.advisedMultiPr,
      checkedFirstPrompt: state.checkedFirstPrompt,
      excludedByFirstPrompt: state.excludedByFirstPrompt,
    });
  }

  private getOrCreateSession(agentId: string): SessionAdvisoryState {
    const existing = this.sessions.get(agentId);
    if (existing) {
      this.sessions.delete(agentId);
      this.sessions.set(agentId, existing);
      return existing;
    }
    const created = createEmptySessionState();
    const persisted = this.persistedRecords.get(hashOpaque("sr-agent-v1", agentId));
    if (persisted) {
      created.hydrated = true;
      created.updatedAtMs = persisted.updatedAtMs;
      created.timelineEpoch = persisted.timelineEpoch;
      created.lastSeenSeq = persisted.lastSeenSeq;
      created.latestPaseoCompactionSeq = persisted.latestPaseoCompactionSeq;
      created.advisedAfterPaseoCompactionSeq = persisted.advisedAfterPaseoCompactionSeq;
      created.lastObservedAgyCheckpointStep = persisted.lastObservedAgyCheckpointStep;
      created.advisedAfterAgyCheckpointStep = persisted.advisedAfterAgyCheckpointStep;
      created.lastPostCompactionAdvisedEditAtMs = persisted.lastPostCompactionAdvisedEditAtMs;
      created.confirmedPrHashes = new Set(persisted.confirmedPrHashes);
      created.advisedMultiPr = persisted.advisedMultiPr;
      created.checkedFirstPrompt = persisted.checkedFirstPrompt;
      created.excludedByFirstPrompt = persisted.excludedByFirstPrompt;
    }
    this.sessions.set(agentId, created);
    if (this.sessions.size > MAX_TRACKED_SESSIONS) {
      const oldest = this.sessions.keys().next().value;
      if (oldest) this.sessions.delete(oldest);
    }
    return created;
  }

  private runSerialized(agentId: string, work: () => Promise<void>): Promise<void> {
    const prev = this.chains.get(agentId) ?? Promise.resolve();
    const next = prev.then(work, work);
    const tail = next.then(
      () => {
        if (this.chains.get(agentId) === tail) this.chains.delete(agentId);
      },
      () => {
        if (this.chains.get(agentId) === tail) this.chains.delete(agentId);
      },
    );
    this.chains.set(agentId, tail);
    return next;
  }

  private async logAudit(row: {
    readonly kind: FreshContextAdvisoryKind;
    readonly source: FreshContextAdvisorySource;
    readonly notice: "appended" | "failed";
    readonly ref: string;
  }): Promise<void> {
    const at = this.deps.nowIso ? this.deps.nowIso() : new Date().toISOString();
    const payload = {
      at,
      event: "fresh_context_advisory",
      kind: row.kind,
      reasonCode: row.kind,
      ruleIds: [`fresh_context:${row.kind}`],
      triggered: true,
      source: row.source,
      notice: row.notice,
      ref: row.ref,
    };
    const line = `${JSON.stringify(payload)}\n`;
    try {
      await mkdir(this.dataDir, { recursive: true, mode: 0o700 });
      await appendFile(join(this.dataDir, FRESH_CONTEXT_AUDIT_FILENAME), line, { mode: 0o600 });
    } catch {
      // Strictly non-blocking: never fail on audit write error.
    }
  }

  private async fetchTimelineWindow(
    handle: AgentHandle,
    turnId: string,
    state: SessionAdvisoryState,
  ): Promise<{
    readonly epoch: string | null;
    readonly entries: readonly TimelineRowLike[];
    readonly reachedStart: boolean;
  } | null> {
    if (typeof handle?.timeline?.refetch !== "function") return null;
    const hydrateFull = !state.hydrated;
    const maxPages = hydrateFull ? MAX_HYDRATE_PAGES : MAX_TURN_PAGES;
    const pages: Array<readonly TimelineRowLike[]> = [];
    let expectedEpoch: string | null = null;
    let cursor: unknown;
    let sawTargetTurn = false;
    let reachedStart = false;

    for (let pageIdx = 0; pageIdx < maxPages; pageIdx += 1) {
      const raw = await handle.timeline
        .refetch(
          pageIdx === 0
            ? { direction: "tail", limit: TIMELINE_PAGE_LIMIT, wholeTurns: true }
            : { direction: "before", cursor: cursor as never, limit: TIMELINE_PAGE_LIMIT, wholeTurns: true },
        )
        .catch(() => null);
      const page = raw as TimelinePageLike | null;
      if (!page || page.error || page.gap || page.staleCursor) {
        return pageIdx === 0 ? null : { epoch: expectedEpoch, entries: pages.flat(), reachedStart };
      }
      const pageEpoch = typeof page.epoch === "string" ? page.epoch : null;
      if (pageIdx === 0) {
        expectedEpoch = pageEpoch;
      } else if (expectedEpoch && pageEpoch && pageEpoch !== expectedEpoch) {
        break;
      }
      const entries = Array.isArray(page.entries) ? page.entries : [];
      pages.unshift(entries);

      if (entries.some((row) => row.turnId === turnId)) {
        sawTargetTurn = true;
      }
      if (!page.hasOlder || !page.startCursor) {
        reachedStart = true;
        break;
      }

      if (!hydrateFull) {
        const oldestRow = entries[0];
        const oldestTurn = oldestRow?.turnId;
        const oldestSeq = oldestRow ? numericRowSeq(oldestRow) : null;
        const reachedKnownHistory =
          state.lastSeenSeq > 0 && oldestSeq !== null && oldestSeq <= state.lastSeenSeq;
        // Never stop early when a newer turn has already appeared at tail before `turnId` was found.
        if (sawTargetTurn && (oldestTurn !== turnId || reachedKnownHistory)) {
          if (state.lastSeenSeq <= 0 || reachedKnownHistory) break;
        }
        if (!sawTargetTurn && reachedKnownHistory) {
          break;
        }
      }
      cursor = page.startCursor;
    }

    return { epoch: expectedEpoch, entries: pages.flat(), reachedStart };
  }

  private async resolveAntigravityTranscript(
    agentId: string,
    provider: string,
    sessionId: string,
  ): Promise<string | null> {
    if (this.deps.resolveAntigravityTranscriptPath) {
      return await Promise.resolve(
        this.deps.resolveAntigravityTranscriptPath({ agentId, provider, sessionId }),
      ).catch(() => null);
    }
    const geminiDirs = await discoverAntigravityGeminiDirs({
      paseoHome: this.paseoHome,
      homeOverride: this.homeDir,
      forceIncludeDefault: true,
    }).catch(() => [join(this.homeDir, ".gemini")]);

    for (const geminiDir of geminiDirs) {
      const logsDir = join(geminiDir, "antigravity-cli", "brain", sessionId, ".system_generated", "logs");
      for (const filename of ["transcript.jsonl", "transcript_full.jsonl"] as const) {
        const candidate = join(logsDir, filename);
        const st = await stat(candidate).catch(() => null);
        if (st?.isFile()) return candidate;
      }
    }
    return null;
  }

  onTurnAfter(
    paseo: Paseo,
    agent: PluginHookAgent,
    outcome: PluginTurnOutcome,
    turnId: string | null | undefined,
  ): Promise<void> {
    if (!this.isEnabled() || outcome.kind !== "completed" || !turnId) {
      return Promise.resolve();
    }
    if (
      isFreshContextAdvisoryExcluded({
        title: agent.title,
        background: agent.background,
        parentAgentId: agent.parentAgentId,
        metadata: agent.metadata,
      })
    ) {
      return Promise.resolve();
    }
    return this.runSerialized(agent.id, () => this.evaluateTurn(paseo, agent, turnId));
  }

  private async evaluateTurn(paseo: Paseo, agent: PluginHookAgent, turnId: string): Promise<void> {
    if (!this.isEnabled()) return;
    await this.ensureStateLoaded();
    if (!this.isEnabled()) return;

    const handle = paseo.agents.ref(agent.id);
    const live = (await handle.refresh().catch(() => null))?.agent;
    if (!this.isEnabled() || !live || live.archivedAt) return;

    const checkLiveExcluded = (
      snap: typeof live,
      firstPromptText?: string | null,
    ): boolean => {
      const lbls = (snap.labels as Record<string, string> | null | undefined) ?? null;
      const meta = (snap.metadata as Record<string, unknown> | null | undefined) ?? null;
      return isFreshContextAdvisoryExcluded({
        title: snap.title ?? agent.title,
        firstPromptText,
        background: snap.background ?? agent.background,
        internal: (snap as { internal?: boolean }).internal,
        parentAgentId: lbls?.["paseo.parent-agent-id"] ?? agent.parentAgentId ?? null,
        labels: lbls,
        metadata: meta,
      });
    };

    if (checkLiveExcluded(live)) return;

    let state = this.getOrCreateSession(agent.id);
    if (state.excludedByFirstPrompt) return;

    const window = await this.fetchTimelineWindow(handle, turnId, state);
    if (!this.isEnabled() || !window) return;

    if (state.timelineEpoch && window.epoch && state.timelineEpoch !== window.epoch) {
      state = createEmptySessionState();
      this.sessions.set(agent.id, state);
    }
    if (window.epoch) state.timelineEpoch = window.epoch;

    const allEntries = window.entries;
    // Slice strictly through the end of `turnId` so rows from a newer interleaved turn
    // are never consumed prematurely or mistaken for prior history.
    let lastTargetIdx = -1;
    for (let i = allEntries.length - 1; i >= 0; i -= 1) {
      if (allEntries[i]!.turnId === turnId) {
        lastTargetIdx = i;
        break;
      }
    }
    if (lastTargetIdx < 0) return;

    const eligibleEntries = allEntries.slice(0, lastTargetIdx + 1);
    if (!state.checkedFirstPrompt && window.reachedStart) {
      const firstPrompt = extractFirstPromptText(eligibleEntries);
      if (firstPrompt) {
        state.checkedFirstPrompt = true;
        if (checkLiveExcluded(live, firstPrompt)) {
          state.excludedByFirstPrompt = true;
          this.syncStateToPersistedMap(agent.id, state);
          await this.savePersistedState();
          return;
        }
      }
    }

    // Group eligible entries into contiguous turns in chronological order.
    const turnGroups: Array<{ readonly turnId: string | null; readonly rows: TimelineRowLike[] }> = [];
    for (const row of eligibleEntries) {
      const rowTurn = row.turnId ?? null;
      const prev = turnGroups[turnGroups.length - 1];
      if (prev && prev.turnId === rowTurn) prev.rows.push(row);
      else turnGroups.push({ turnId: rowTurn, rows: [row] });
    }

    // Assign monotonic sequences (using real numeric sequences whenever available).
    let seqFallback = Math.max(state.lastSeenSeq + 1, 1);
    const sequencedGroups = turnGroups.map((group) => ({
      turnId: group.turnId,
      rows: group.rows.map((row) => {
        const seq = rowSequence(row, seqFallback);
        seqFallback = Math.max(seqFallback, seq + 1);
        return { row, seq };
      }),
    }));

    const targetGroup = sequencedGroups[sequencedGroups.length - 1]!;
    const targetMaxSeq = targetGroup.rows[targetGroup.rows.length - 1]!.seq;
    // Already completely consumed in an earlier call (e.g. duplicate or out-of-order late event).
    if (state.hydrated && targetMaxSeq <= state.lastSeenSeq) return;

    const priorGroups = sequencedGroups.slice(0, -1);

    // 1. Fold any unconsumed prior turns (both cold hydration and interleaved missed turns).
    for (const group of priorGroups) {
      const validCommandCompaction = isValidatedCompactionCommandTurn(group.rows.map((r) => r.row));
      let groupMaxCompactionSeq = -1;
      for (const { row, seq } of group.rows) {
        const item = row.item;
        if (!item) continue;
        // Always check existing notices even if seq <= lastSeenSeq to support append-failure recovery.
        parseExistingNoticeItem(item, state);
        if (state.hydrated && seq <= state.lastSeenSeq) continue;

        if (item.type === "compaction" && item.status === "completed") {
          groupMaxCompactionSeq = Math.max(groupMaxCompactionSeq, seq);
        } else if (validCommandCompaction && (isCompactionUserMessage(item) || isCompactionTurnId(row.turnId))) {
          groupMaxCompactionSeq = Math.max(groupMaxCompactionSeq, seq);
        }

        if (item.type === "tool_call" && item.status === "completed" && item.error == null) {
          const shell = extractUnknownShellArgs(item);
          if (shell) {
            const sig = detectShellDeliverySignals(shell.command, {
              output: shell.output,
              exitCode: shell.exitCode,
              status: item.status,
              error: item.error,
              cwd: shell.cwd || agent.cwd,
              homeDir: this.homeDir,
            });
            for (const prKey of sig.createdPrKeys) {
              state.confirmedPrHashes.add(hashOpaque("sr-pr-v1", `${agent.id}\0${prKey}`, 16));
            }
          }
        }
      }
      if (groupMaxCompactionSeq > state.latestPaseoCompactionSeq) {
        state.latestPaseoCompactionSeq = groupMaxCompactionSeq;
      }
    }
    state.hydrated = true;

    // 2. Scan targetTurnId in strict chronological sequence order.
    const validTargetCommandCompaction = isValidatedCompactionCommandTurn(
      targetGroup.rows.map((r) => r.row),
    );
    let turnHadDeliveryEdit = false;
    let latestTurnEditTimestampMs: number | null = null;
    let effectivePaseoCompactionBeforeEdit = -1;
    let runningPaseoCompactionSeq = state.latestPaseoCompactionSeq;
    let turnAddedNewDistinctPr = false;

    for (const { row, seq } of targetGroup.rows) {
      const item = row.item;
      if (!item) continue;
      parseExistingNoticeItem(item, state);
      if (seq <= state.lastSeenSeq) continue;

      if (item.type === "compaction" && item.status === "completed") {
        if (seq > runningPaseoCompactionSeq) runningPaseoCompactionSeq = seq;
        continue;
      }
      if (
        validTargetCommandCompaction &&
        (isCompactionUserMessage(item) || isCompactionTurnId(row.turnId))
      ) {
        if (seq > runningPaseoCompactionSeq) runningPaseoCompactionSeq = seq;
        continue;
      }

      if (item.type !== "tool_call") continue;

      let rowIsDeliveryEdit = isSucceededEditOrWriteToolCall(item);
      const shell = extractUnknownShellArgs(item);
      if (shell && item.status === "completed" && item.error == null) {
        const sig = detectShellDeliverySignals(shell.command, {
          output: shell.output,
          exitCode: shell.exitCode,
          status: item.status,
          error: item.error,
          cwd: shell.cwd || agent.cwd,
          homeDir: this.homeDir,
        });
        if (sig.hasGitCommit) rowIsDeliveryEdit = true;
        for (const prKey of sig.createdPrKeys) {
          const prHash = hashOpaque("sr-pr-v1", `${agent.id}\0${prKey}`, 16);
          if (!state.confirmedPrHashes.has(prHash)) {
            state.confirmedPrHashes.add(prHash);
            turnAddedNewDistinctPr = true;
          }
        }
      }

      if (rowIsDeliveryEdit) {
        turnHadDeliveryEdit = true;
        const tsMs = parseTimestampMs(row.timestamp);
        if (tsMs !== null && (latestTurnEditTimestampMs === null || tsMs > latestTurnEditTimestampMs)) {
          latestTurnEditTimestampMs = tsMs;
        }
        if (runningPaseoCompactionSeq >= 0 && runningPaseoCompactionSeq < seq) {
          effectivePaseoCompactionBeforeEdit = Math.max(
            effectivePaseoCompactionBeforeEdit,
            runningPaseoCompactionSeq,
          );
        }
      }
    }

    state.latestPaseoCompactionSeq = runningPaseoCompactionSeq;
    state.lastSeenSeq = Math.max(state.lastSeenSeq, targetMaxSeq);

    // 3. Check Antigravity native CHECKPOINT records when applicable (async, home-confined, fail-open).
    const priorObservedAgyStep = state.lastObservedAgyCheckpointStep;
    let agyScan: AgyCheckpointScanResult | null = null;
    const providerMeta = this.deps.getProviderMeta?.();
    const effectiveProvider = live.provider ?? agent.provider;
    if (isAntigravityFamily(effectiveProvider, providerMeta)) {
      const agySessionId = extractAntigravitySessionId(
        live as Parameters<typeof extractAntigravitySessionId>[0],
      );
      if (agySessionId) {
        const transcriptPath = await this.resolveAntigravityTranscript(
          agent.id,
          effectiveProvider,
          agySessionId,
        );
        if (!this.isEnabled()) return;
        if (transcriptPath) {
          agyScan = await scanAntigravityTranscriptForCheckpoints(transcriptPath, {
            homeDir: this.homeDir,
            cursor: state.agyCursor,
          });
          if (!this.isEnabled()) return;
          if (agyScan) {
            state.agyCursor = agyScan.cursor;
            if (agyScan.lastCheckpointStep > state.lastObservedAgyCheckpointStep) {
              state.lastObservedAgyCheckpointStep = agyScan.lastCheckpointStep;
            }
          }
        }
      }
    }

    // 4. Evaluate trigger (a): post_compaction_edit with strict pre-edit proof & cross-source coalescing.
    const paseoCompactionTriggered =
      turnHadDeliveryEdit &&
      effectivePaseoCompactionBeforeEdit >= 0 &&
      effectivePaseoCompactionBeforeEdit > state.advisedAfterPaseoCompactionSeq;

    let effectiveAgyCheckpointBeforeEdit = -1;
    if (agyScan && agyScan.checkpoints.length > 0) {
      for (const cp of agyScan.checkpoints) {
        // Absorb a delayed CHECKPOINT that already preceded an earlier advised post-compaction edit.
        if (
          state.lastPostCompactionAdvisedEditAtMs !== null &&
          cp.createdAtMs !== null &&
          cp.createdAtMs <= state.lastPostCompactionAdvisedEditAtMs
        ) {
          if (cp.stepIndex > state.advisedAfterAgyCheckpointStep) {
            state.advisedAfterAgyCheckpointStep = cp.stepIndex;
          }
          continue;
        }
        if (!turnHadDeliveryEdit) continue;
        // Never attribute a checkpoint whose timestamp is at or after the turn's edit.
        if (
          cp.createdAtMs !== null &&
          latestTurnEditTimestampMs !== null &&
          cp.createdAtMs >= latestTurnEditTimestampMs
        ) {
          continue;
        }
        // Require positive proof that this CHECKPOINT preceded the current turn's edit.
        const happenedInEarlierTurn =
          priorObservedAgyStep >= 0 && cp.stepIndex <= priorObservedAgyStep;
        const transcriptProvesPostCheckpointEdit =
          agyScan.lastTranscriptDeliveryEditStep > cp.stepIndex;
        const timestampProvesPostCheckpointEdit =
          cp.createdAtMs !== null &&
          latestTurnEditTimestampMs !== null &&
          cp.createdAtMs < latestTurnEditTimestampMs;
        if (
          happenedInEarlierTurn ||
          transcriptProvesPostCheckpointEdit ||
          timestampProvesPostCheckpointEdit
        ) {
          effectiveAgyCheckpointBeforeEdit = Math.max(
            effectiveAgyCheckpointBeforeEdit,
            cp.stepIndex,
          );
        }
      }
    } else if (
      turnHadDeliveryEdit &&
      priorObservedAgyStep >= 0 &&
      priorObservedAgyStep > state.advisedAfterAgyCheckpointStep
    ) {
      effectiveAgyCheckpointBeforeEdit = priorObservedAgyStep;
    }

    const agyCheckpointTriggered =
      turnHadDeliveryEdit &&
      effectiveAgyCheckpointBeforeEdit >= 0 &&
      effectiveAgyCheckpointBeforeEdit > state.advisedAfterAgyCheckpointStep;

    const triggerPostCompaction = paseoCompactionTriggered || agyCheckpointTriggered;

    // 5. Evaluate trigger (b): multi_pr_hot_session (2nd distinct confirmed PR creation).
    const triggerMultiPr =
      turnAddedNewDistinctPr && state.confirmedPrHashes.size >= 2 && !state.advisedMultiPr;

    if (!triggerPostCompaction && !triggerMultiPr) {
      this.syncStateToPersistedMap(agent.id, state);
      await this.savePersistedState();
      return;
    }

    // Only advance each watermark to the compaction/checkpoint that actually preceded this edit.
    const nextPaseoWatermark = triggerPostCompaction
      ? Math.max(state.advisedAfterPaseoCompactionSeq, effectivePaseoCompactionBeforeEdit)
      : state.advisedAfterPaseoCompactionSeq;
    const nextAgyWatermark = triggerPostCompaction
      ? Math.max(state.advisedAfterAgyCheckpointStep, effectiveAgyCheckpointBeforeEdit)
      : state.advisedAfterAgyCheckpointStep;

    const noticeId =
      triggerPostCompaction && triggerMultiPr
        ? `${FRESH_CONTEXT_NOTICE_PREFIX}both:p${nextPaseoWatermark}:a${nextAgyWatermark}`
        : triggerPostCompaction
          ? `${FRESH_CONTEXT_NOTICE_PREFIX}post-compaction:p${nextPaseoWatermark}:a${nextAgyWatermark}`
          : `${FRESH_CONTEXT_NOTICE_PREFIX}multi-pr`;

    // Bound repeated append failures for the same noticeId while never marking failed sends as delivered.
    const priorFailures = state.appendFailureCounts.get(noticeId) ?? 0;
    if (priorFailures >= MAX_APPEND_FAILURE_RETRIES) {
      this.syncStateToPersistedMap(agent.id, state);
      await this.savePersistedState();
      return;
    }

    // Re-verify live eligibility right before append so late opt-out labels or policy toggles take effect.
    if (!this.isEnabled()) return;
    const preAppendLive = (await handle.refresh().catch(() => null))?.agent;
    if (!this.isEnabled() || !preAppendLive || preAppendLive.archivedAt) return;
    if (checkLiveExcluded(preAppendLive)) {
      this.syncStateToPersistedMap(agent.id, state);
      await this.savePersistedState();
      return;
    }

    const hint =
      triggerPostCompaction && triggerMultiPr
        ? COMBINED_FRESH_CONTEXT_HINT
        : triggerPostCompaction
          ? POST_COMPACTION_HINT
          : MULTI_PR_HINT;

    let noticeOutcome: "appended" | "failed" = "appended";
    try {
      await handle.timeline.append({
        type: "plugin",
        kind: "prompt-guard",
        version: 1,
        id: noticeId,
        data: { hint },
      });
    } catch {
      noticeOutcome = "failed";
    }

    if (noticeOutcome === "appended") {
      state.appendFailureCounts.delete(noticeId);
      if (triggerPostCompaction) {
        state.advisedAfterPaseoCompactionSeq = nextPaseoWatermark;
        state.advisedAfterAgyCheckpointStep = nextAgyWatermark;
        if (latestTurnEditTimestampMs !== null) {
          state.lastPostCompactionAdvisedEditAtMs =
            state.lastPostCompactionAdvisedEditAtMs === null
              ? latestTurnEditTimestampMs
              : Math.max(state.lastPostCompactionAdvisedEditAtMs, latestTurnEditTimestampMs);
        }
      }
      if (triggerMultiPr) {
        state.advisedMultiPr = true;
      }
    } else {
      state.appendFailureCounts.set(noticeId, priorFailures + 1);
    }

    this.syncStateToPersistedMap(agent.id, state);
    await this.savePersistedState();

    const ref = createHash("sha256")
      .update(`${agent.id}\n${turnId}`)
      .digest("hex")
      .slice(0, 16);

    if (triggerPostCompaction) {
      const source: FreshContextAdvisorySource =
        paseoCompactionTriggered && agyCheckpointTriggered
          ? "paseo_and_checkpoint"
          : agyCheckpointTriggered
            ? "antigravity_checkpoint"
            : "paseo_timeline";
      await this.logAudit({
        kind: "post_compaction_edit",
        source,
        notice: noticeOutcome,
        ref,
      });
    }
    if (triggerMultiPr) {
      await this.logAudit({
        kind: "multi_pr_hot_session",
        source: "shell_pr_create",
        notice: noticeOutcome,
        ref,
      });
    }
  }

  /** Clears in-memory session cache on close while preserving sanitized disk dedup state for resume. */
  onAgentClosed(agentId: string): void {
    this.sessions.delete(agentId);
  }

  /** Clears both in-memory cache and persisted dedup state when an agent is archived permanently. */
  onAgentArchived(agentId: string): void {
    this.sessions.delete(agentId);
    const key = hashOpaque("sr-agent-v1", agentId);
    if (this.persistedRecords.delete(key)) {
      void this.savePersistedState().catch(() => {});
    }
  }

  /** Backward-compatible alias that clears in-memory state. */
  onAgentEnded(agentId: string): void {
    this.onAgentClosed(agentId);
  }

  dispose(): void {
    this.disposed = true;
    this.sessions.clear();
    this.chains.clear();
  }
}
