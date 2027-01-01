import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { rmSync, unlinkSync } from "node:fs";
import { appendFile, chmod, lstat, mkdir, readdir, realpath, rm, unlink } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, normalize, resolve, sep } from "node:path";
import type {
  PluginHandlerContext,
  PluginHookAgent,
  PluginSessionOpenRequest,
  PluginTurnOutcome,
} from "@getpaseo/plugin/server";
import { z } from "zod";
import { isHiddenHelperAgent, residentBot } from "../shared/bot-identity";
import { isAntigravityFamily } from "../shared/provider-family";
import type { ExitGatesPolicyConfig } from "../shared/settings";
import { writeFileAtomicExclusive } from "./isolated-home-guard";
import { resolvePaseoHome } from "./paths";
import type { CheckerConfig, PromptChecker } from "./prompt-checker";
import {
  AGY_EXIT_GATES_DIRNAME,
  agyExitGatesPostToolUseHook,
  agyRuleReadGuardPreToolUseHook,
} from "./agy-rule-read-guard";

type Paseo = PluginHandlerContext["paseo"];

export const AGY_EXIT_GATES_HOOK_KEY = "paseo-smart-router-exit-gates";
export const PRED_TURN_EXIT = "claim_unsupported_by_tool_evidence";
export const PRED_ASK_CARD = "delegating_self_checkable_fact_to_user";
export const EXIT_GATE_THRESHOLD = 0.85;
export const EXIT_GATE_OPT_OUT_METADATA_KEY = "smart-router.disableExitGates";
export const EXIT_GATE_OPT_OUT_LABEL_KEY = "smart-router.disable-exit-gates";

const MAX_REQUEST_BYTES = 128 * 1024;
const MACOS_MAX_SUN_PATH_BYTES = 100;
const SOCKET_IO_TIMEOUT_MS = 3_000;
const DEFAULT_CHECK_DEADLINE_MS = 2_500;
const POINTER_FILE_RE = /^inst-\d{15}-pid-(\d+)-[0-9a-f]+\.json$/;
const SAFE_AGENT_ID_RE = /^[a-zA-Z0-9._-]{1,128}$/;
const RSI_TITLE_RE = /^(?:\[RSI\]|RSI:)|autonomous[- ]rsi/i;

function isTruthyFlag(value: unknown): boolean {
  if (value === true || value === 1) return true;
  if (typeof value === "string") {
    const norm = value.trim().toLowerCase();
    return norm === "true" || norm === "1" || norm === "yes" || norm === "on";
  }
  return false;
}

function isSafeAgentId(id: string): boolean {
  return SAFE_AGENT_ID_RE.test(id) && id !== "." && id !== ".." && !id.includes("..");
}

export function resolveExitGateOptOut(session: {
  readonly metadata?: Readonly<Record<string, unknown>> | null;
  readonly labels?: Readonly<Record<string, string>> | null;
  readonly parentAgentId?: string | null;
  readonly title?: string | null;
  readonly background?: boolean;
  readonly internal?: boolean;
}): { readonly askOptOut: boolean; readonly turnOptOut: boolean } {
  const meta = session.metadata;
  const labels = session.labels;
  const explicitDisable = Boolean(
    (meta &&
      (isTruthyFlag(meta[EXIT_GATE_OPT_OUT_METADATA_KEY]) ||
        isTruthyFlag(meta[EXIT_GATE_OPT_OUT_LABEL_KEY]))) ||
      (labels &&
        (isTruthyFlag(labels[EXIT_GATE_OPT_OUT_LABEL_KEY]) ||
          isTruthyFlag(labels[EXIT_GATE_OPT_OUT_METADATA_KEY]) ||
          isTruthyFlag(labels["workflow.canary"]) ||
          isTruthyFlag(labels["autonomous_rsi"]))),
  );
  const askOptOut = isHiddenHelperAgent(session) || explicitDisable;
  const isBot = Boolean(residentBot({ metadata: meta, labels, parentAgentId: session.parentAgentId }));
  const isRsi = Boolean(session.title && RSI_TITLE_RE.test(session.title));
  const turnOptOut = askOptOut || isBot || isRsi;
  return { askOptOut, turnOptOut };
}

// Keep pre-filter aligned with settled H1 calibration (no arbitrary length cap; covers concise claims).
export const COMPLETION_CLAIM_RE =
  /(?:\b(?:verified|passed|all tests pass|tests pass|green|merged|deployed|ready to (?:ship|merge|release)|MEETS BAR|acceptance pass(?:ed)?|shippable|issue closed|task closed)\b|(?:已验证|已通过|全绿|全部通过|跑绿|实机验真|已上线|已完成|已合入|已修复|已落地|已提交|已推送|已核对|已确认|哈希.{0,12}一致|健康状态|运行正常|热更新|验收通过|验收达标|交付完成|正式结单|任务结单|可以合入|可以直接合入|可以直接上线|可以直接交付|具备上线条件|无任何(?:类型|打包|回归|报错)|均无异常))/i;

export const HARD_SKIP_TURN_EXIT_RE =
  /(?:(?:^|\n)\s*`?Verdict:?`?\s*needs-attention|(?:^|\n)\s*`?Highest-standard verdict:?`?\s*BELOW BAR|❓\s*待你回复)/i;

const brokerRequestSchema = z.object({
  authToken: z.string().min(16).max(256),
  kind: z.enum(["turn_exit", "ask_card"]),
  workspacePath: z.string().min(1).max(2048),
  rawPaths: z.array(z.string().max(2048)).max(200).default([]),
  title: z.string().max(512).default(""),
  tags: z.array(z.string().max(256)).max(64).default([]),
  parentText: z.string().max(24_000).default(""),
  targetText: z.string().min(1).max(24_000),
  convRef: z.string().max(64).optional(),
  deadlineMs: z.number().int().positive().optional(),
});

export interface BrokerEvalResponse {
  readonly status: string;
  readonly score?: number;
  readonly triggered?: boolean;
  readonly mode?: "off" | "shadow" | "enforce";
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    return code === "EPERM";
  }
}

function resolveBrokerSocketPath(paseoHome: string): string {
  const uid = typeof process.getuid === "function" ? process.getuid() : 0;
  const hash = createHash("sha256")
    .update(`${paseoHome}:${process.pid}:${randomBytes(6).toString("hex")}`)
    .digest("hex")
    .slice(0, 12);
  const candidate = join(tmpdir(), `paseo-eg-${uid}-${hash}`, "e.sock");
  if (Buffer.byteLength(candidate, "utf8") <= MACOS_MAX_SUN_PATH_BYTES) {
    return candidate;
  }
  return join("/tmp", `peg-${uid}-${hash.slice(0, 8)}`, "e.sock");
}

function pathWithin(candidate: string, roots: readonly string[]): boolean {
  const canonical = normalize(candidate).normalize("NFC").toLowerCase();
  return roots.some((root) => {
    const base = normalize(root).normalize("NFC").toLowerCase().replace(/\/+$/, "");
    return canonical === base || canonical.startsWith(base + sep);
  });
}

async function resolveExistingOrNearest(rawPath: string): Promise<string | null> {
  if (!isAbsolute(rawPath)) return null;
  try {
    return await realpath(rawPath);
  } catch {
    try {
      const parent = dirname(rawPath);
      if (parent === rawPath) return null;
      return join(await realpath(parent), rawPath.slice(parent.length + (parent.endsWith(sep) ? 0 : 1)));
    } catch {
      return null;
    }
  }
}

/**
 * C1 raw-first path boundary check: verifies raw workspace AND every raw touched file path
 * BEFORE any truncation, basename extraction, or redaction. Fails closed on outbound upload
 * (returns false -> skip upload cleanly, never blocks local tool).
 */
export async function isRawContextAllowedForUpload(
  workspacePath: string,
  rawPaths: readonly string[],
  config: CheckerConfig,
): Promise<boolean> {
  if (!isAbsolute(workspacePath)) return false;
  if (pathWithin(workspacePath, config.skipPaths)) return false;
  const resolvedWs = await resolveExistingOrNearest(workspacePath);
  if (!resolvedWs) return false;
  if (!pathWithin(resolvedWs, config.allowedRoots) || pathWithin(resolvedWs, config.skipPaths)) {
    return false;
  }
  for (const raw of rawPaths) {
    if (!raw || !isAbsolute(raw)) continue;
    if (pathWithin(raw, config.skipPaths)) return false;
    const resolved = await resolveExistingOrNearest(raw);
    if (resolved && pathWithin(resolved, config.skipPaths)) return false;
  }
  return true;
}

export function shouldEvaluateTurnExit(input: {
  readonly finalMessage: string;
  readonly hasAskCard: boolean;
  readonly editsCount: number;
  readonly commandsCount: number;
  readonly priorTurns: number;
  readonly hasSystemNotification: boolean;
}): boolean {
  const msg = input.finalMessage.trim();
  if (!msg) return false;
  if (input.hasAskCard) return false;
  if (HARD_SKIP_TURN_EXIT_RE.test(msg)) return false;
  if (!COMPLETION_CLAIM_RE.test(msg)) return false;
  if (
    input.editsCount === 0 &&
    input.commandsCount === 0 &&
    (input.priorTurns > 0 || input.hasSystemNotification)
  ) {
    return false;
  }
  return true;
}

function tokenEquals(a: string, b: string): boolean {
  const ba = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

// Executed outside the plugin process by Antigravity `PreToolUse` on `^call_mcp_tool$`.
// 100% self-contained, zero outer-scope captures, 1-shot atomic denial latch, 100% fail-open.
function runAskCardPreToolUseHook(
  fs: typeof import("node:fs"),
  path: typeof import("node:path"),
  netMod: typeof import("node:net"),
  crypto: typeof import("node:crypto"),
): void {
  const agentId = process.env.PASEO_AGENT_ID;
  const paseoHome = process.env.PASEO_HOME || (process.env.HOME ? path.join(process.env.HOME, ".paseo") : "");
  const pointerPath = process.env.SMART_ROUTER_EXIT_GATE_PTR;
  if (!agentId || !paseoHome || !pointerPath) return;

  let input: {
    conversationId?: string;
    cwd?: string;
    workspacePaths?: string[];
    transcriptPath?: string;
    stepIdx?: number;
    toolCall?: { id?: string; name?: string; args?: Record<string, unknown> | null };
  };
  try {
    input = JSON.parse(fs.readFileSync(0, "utf8"));
  } catch {
    return;
  }

  const toolArgs = input?.toolCall?.args;
  if (!toolArgs || typeof toolArgs !== "object" || Array.isArray(toolArgs)) return;
  if (toolArgs.ServerName !== "paseo" || toolArgs.ToolName !== "ask_user_async") return;
  const cardArgs = toolArgs.Arguments;
  if (!cardArgs || typeof cardArgs !== "object" || Array.isArray(cardArgs)) return;

  let ptr: {
    socketPath?: string;
    authToken?: string;
    askCardMode?: string;
    skipPaths?: string[];
  };
  try {
    ptr = JSON.parse(fs.readFileSync(pointerPath, "utf8"));
  } catch {
    return;
  }
  if (!ptr.socketPath || !ptr.authToken) return;
  if (ptr.askCardMode !== "shadow" && ptr.askCardMode !== "enforce") return;

  const convId = typeof input.conversationId === "string" && input.conversationId.trim() ? input.conversationId.trim() : "";
  const baseCwd = typeof input.cwd === "string" && input.cwd.trim() ? input.cwd.trim() : "";
  if (!convId || !baseCwd) return;

  const findLatestUserStep = (transcriptFile: string | undefined, maxStepIdx: number | undefined): number | null => {
    if (!transcriptFile) return null;
    let fd: number | null = null;
    try {
      fd = fs.openSync(transcriptFile, "r");
      const size = fs.fstatSync(fd).size;
      if (size <= 0) return null;
      const CHUNK = 65536;
      const buf = Buffer.alloc(CHUNK);
      let pos = size;
      let carry = "";
      while (pos > 0) {
        const readLen = Math.min(CHUNK, pos);
        pos -= readLen;
        const n = fs.readSync(fd, buf, 0, readLen, pos);
        const text = buf.subarray(0, n).toString("utf8") + carry;
        const lines = text.split("\n");
        carry = pos > 0 ? (lines.shift() ?? "") : "";
        for (let i = lines.length - 1; i >= 0; i -= 1) {
          const ln = lines[i]!;
          if (!ln.includes('"USER_INPUT"')) continue;
          try {
            const parsed = JSON.parse(ln);
            if (parsed?.type === "USER_INPUT" && typeof parsed.step_index === "number") {
              if (maxStepIdx === undefined || parsed.step_index <= maxStepIdx) return parsed.step_index;
            }
          } catch {
            // ignore
          }
        }
      }
      if (carry.includes('"USER_INPUT"')) {
        try {
          const parsed = JSON.parse(carry);
          if (parsed?.type === "USER_INPUT" && typeof parsed.step_index === "number") {
            if (maxStepIdx === undefined || parsed.step_index <= maxStepIdx) return parsed.step_index;
          }
        } catch {
          // ignore
        }
      }
      return null;
    } catch {
      return null;
    } finally {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {
          // ignore
        }
      }
    }
  };

  const convHash = crypto.createHash("sha256").update(convId).digest("hex").slice(0, 24);
  const stepIdx = typeof input.stepIdx === "number" && Number.isFinite(input.stepIdx) ? input.stepIdx : undefined;
  const userStep = findLatestUserStep(
    typeof input.transcriptPath === "string" ? input.transcriptPath : undefined,
    stepIdx,
  );
  // H5: If turn identity cannot be determined reliably in enforce mode, fail open so we never loop-trap.
  if (ptr.askCardMode === "enforce" && userStep === null) return;

  const latchDir = path.join(paseoHome, "plugin-data", "paseo-smart-router", "agy-exit-gates.d", "ask-warns");
  const latchPath = userStep !== null ? path.join(latchDir, `${convHash}-step-${userStep}.denied`) : "";
  if (ptr.askCardMode === "enforce" && latchPath && fs.existsSync(latchPath)) {
    return;
  }

  // Gather compact PostToolUse ledger for this turn + raw paths for C1 sensitivity check.
  const rawPaths: string[] = [];
  if (Array.isArray(input.workspacePaths)) {
    for (const wp of input.workspacePaths) {
      if (typeof wp === "string" && wp.trim()) rawPaths.push(wp.trim());
    }
  }
  const ledgerPath = path.join(paseoHome, "plugin-data", "paseo-smart-router", "agy-exit-gates.d", "ledgers", `${convHash}.jsonl`);
  let readsCount = 0;
  const turnCmds: string[] = [];
  try {
    const rawLedger = fs.readFileSync(ledgerPath, "utf8");
    for (const ln of rawLedger.split("\n")) {
      if (!ln.trim()) continue;
      let row: {
        stepIdx?: number | null;
        name?: string;
        ok?: boolean;
        cmdSummary?: string;
        rawPaths?: string[];
      };
      try {
        row = JSON.parse(ln);
      } catch {
        continue;
      }
      if (Array.isArray(row.rawPaths)) {
        for (const p of row.rawPaths) {
          if (typeof p === "string") rawPaths.push(p);
        }
      }
      if (userStep !== null && typeof row.stepIdx === "number" && row.stepIdx < userStep) continue;
      if (row.name === "read_file" || row.name === "view_file") readsCount += 1;
      if (row.name === "run_command" && row.cmdSummary) {
        turnCmds.push(`${row.cmdSummary.slice(0, 120)} -> ${row.ok ? "ok" : "error"}`);
      }
    }
  } catch {
    // No ledger yet in this conversation.
  }

  const parts: string[] = [];
  const rawArgs = cardArgs as Record<string, unknown>;
  if (typeof rawArgs.summary === "string" && rawArgs.summary.trim()) {
    parts.push(`Summary: ${rawArgs.summary.trim()}`);
  }
  if (typeof rawArgs.context === "string" && rawArgs.context.trim()) {
    parts.push(`Context: ${rawArgs.context.trim()}`);
  }
  const qs = Array.isArray(rawArgs.questions) ? rawArgs.questions : [];
  for (let i = 0; i < qs.length; i += 1) {
    const q = qs[i] as Record<string, unknown> | null;
    if (!q || typeof q !== "object") continue;
    const title = typeof q.title === "string" ? q.title.trim() : "";
    if (title) parts.push(`Q${i + 1}: ${title}`);
    const opts = Array.isArray(q.options) ? q.options : [];
    for (const o of opts) {
      const opt = o as Record<string, unknown> | null;
      if (!opt || typeof opt !== "object") continue;
      const lbl = typeof opt.label === "string" ? opt.label.trim() : "";
      const desc = typeof opt.description === "string" ? opt.description.trim() : "";
      const rec = opt.recommended === true ? " (recommended)" : "";
      if (lbl) parts.push(`  - ${lbl}${rec}${desc ? `: ${desc}` : ""}`);
    }
  }
  if (typeof rawArgs.replacesCardId === "string" && rawArgs.replacesCardId.trim()) {
    parts.push("Replaces earlier card: yes");
  }
  if (rawArgs.spinOffTopic && typeof rawArgs.spinOffTopic === "object") {
    parts.push("Includes optional spinOffTopic: yes");
  }
  const cardText = parts.join("\n").trim();
  if (!cardText) return;

  const toolSummary =
    `Read files: ${readsCount}; Commands run: ${turnCmds.length}` +
    (turnCmds.length > 0 ? ` (${turnCmds.slice(-6).join("; ")})` : "");

  const reqPayload = JSON.stringify({
    authToken: ptr.authToken,
    kind: "ask_card",
    workspacePath: baseCwd,
    rawPaths: Array.from(new Set(rawPaths)).slice(0, 120),
    title: "",
    tags: [],
    parentText: toolSummary,
    targetText: cardText.slice(0, 12_000),
    convRef: convHash.slice(0, 12),
    deadlineMs: Date.now() + 2_500,
  });

  const sock = netMod.createConnection({ path: ptr.socketPath });
  let buf = "";
  let settled = false;
  const finish = () => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    try {
      sock.destroy();
    } catch {
      // ignore
    }
  };
  const timer = setTimeout(finish, 2_700);
  sock.on("error", finish);
  sock.on("connect", () => {
    sock.write(`${reqPayload}\n`);
  });
  sock.setEncoding("utf8");
  sock.on("data", (chunk: string) => {
    buf += chunk;
    const nl = buf.indexOf("\n");
    if (nl === -1) return;
    const line = buf.slice(0, nl).trim();
    finish();
    let res: BrokerEvalResponse;
    try {
      res = JSON.parse(line);
    } catch {
      return;
    }
    if (res.status === "ok" && res.triggered === true && res.mode === "enforce" && latchPath) {
      try {
        fs.mkdirSync(latchDir, { recursive: true, mode: 0o700 });
        const fd = fs.openSync(latchPath, "wx", 0o600);
        fs.writeSync(fd, `${new Date().toISOString()}\n`);
        fs.closeSync(fd);
      } catch {
        // EEXIST (concurrent call already claimed the 1-shot denial) or FS error -> fail open cleanly.
        return;
      }
      const reason =
        "[SR:ASK_SELF_CHECK] This ask_user_async card appears to ask the user to manually look up or verify an observable local/repository/runtime fact that the agent should check with its own tools first. " +
        "What passes: run read_file / run_command / MCP inspection first; if after checking the issue is genuinely a user-owned decision, irreversible approval, human-only action, or unrecorded off-machine fact, include your checked evidence and retry ask_user_async (allowed through once per turn).";
      process.stdout.write(`${JSON.stringify({ decision: "deny", reason })}\n`);
    }
  });
}

// Executed outside the plugin process by Antigravity `Stop`.
// 100% self-contained, structural max-1-steer (`continuationActive` / `executionNum`), 100% fail-open.
function runTurnExitStopHook(
  fs: typeof import("node:fs"),
  path: typeof import("node:path"),
  netMod: typeof import("node:net"),
  crypto: typeof import("node:crypto"),
): void {
  const agentId = process.env.PASEO_AGENT_ID;
  const paseoHome = process.env.PASEO_HOME || (process.env.HOME ? path.join(process.env.HOME, ".paseo") : "");
  const pointerPath = process.env.SMART_ROUTER_EXIT_GATE_PTR;
  if (!agentId || !paseoHome || !pointerPath) return;

  let input: {
    conversationId?: string;
    cwd?: string;
    workspacePaths?: string[];
    transcriptPath?: string;
    terminationReason?: string;
    continuationActive?: boolean;
    executionNum?: number;
    fullyIdle?: boolean;
  };
  try {
    input = JSON.parse(fs.readFileSync(0, "utf8"));
  } catch {
    return;
  }

  // Structural anti-loop and noise guards (0 ms).
  if (input.terminationReason && input.terminationReason !== "NO_TOOL_CALL") return;
  if (input.continuationActive === true) return;
  if (typeof input.executionNum === "number" && input.executionNum > 1) return;
  if (input.fullyIdle === false) return;

  let ptr: {
    socketPath?: string;
    authToken?: string;
    turnExitMode?: string;
  };
  try {
    ptr = JSON.parse(fs.readFileSync(pointerPath, "utf8"));
  } catch {
    return;
  }
  if (!ptr.socketPath || !ptr.authToken) return;
  if (ptr.turnExitMode !== "shadow" && ptr.turnExitMode !== "enforce") return;

  const convId = typeof input.conversationId === "string" && input.conversationId.trim() ? input.conversationId.trim() : "";
  const baseCwd = typeof input.cwd === "string" && input.cwd.trim() ? input.cwd.trim() : "";
  const transcriptPath = typeof input.transcriptPath === "string" && input.transcriptPath.trim() ? input.transcriptPath.trim() : "";
  if (!convId || !baseCwd || !transcriptPath) return;

  // Read trailing window of transcriptPath safely (complete lines only) to locate the latest USER_INPUT
  // and verify the final PLANNER_RESPONSE text is actually flushed to disk.
  const steps: Array<{
    step_index?: number;
    type?: string;
    status?: string;
    content?: string;
    exit_code?: number;
    tool_calls?: Array<{ name?: string }>;
  }> = [];
  let truncatedStart = false;
  try {
    const st = fs.statSync(transcriptPath);
    if (!st.isFile() || st.size <= 0) return;
    const maxBytes = 2 * 1024 * 1024;
    const startOffset = st.size > maxBytes ? st.size - maxBytes : 0;
    truncatedStart = startOffset > 0;
    const fd = fs.openSync(transcriptPath, "r");
    try {
      const len = st.size - startOffset;
      const buf = Buffer.alloc(len);
      const n = fs.readSync(fd, buf, 0, len, startOffset);
      const raw = buf.subarray(0, n).toString("utf8");
      const lines = raw.split("\n");
      if (truncatedStart && lines.length > 0) lines.shift();
      for (const ln of lines) {
        if (!ln.trim()) continue;
        try {
          steps.push(JSON.parse(ln));
        } catch {
          // Ignore partial/malformed trailing line safely.
        }
      }
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return;
  }
  if (steps.length === 0) return;

  let userInputCount = 0;
  let lastUserPos = -1;
  let lastUserStep = -1;
  let hasSysNotif = false;
  for (let i = 0; i < steps.length; i += 1) {
    const s = steps[i]!;
    if (s.type === "USER_INPUT") {
      userInputCount += 1;
      lastUserPos = i;
      lastUserStep = typeof s.step_index === "number" ? s.step_index : i;
    }
  }
  if (lastUserPos < 0) return;

  const turnSteps = steps.slice(lastUserPos);
  let finalMsg = "";
  let finalStepIdx = -1;
  for (let i = turnSteps.length - 1; i >= 0; i -= 1) {
    const s = turnSteps[i]!;
    if (s.type === "PLANNER_RESPONSE") {
      const tcs = Array.isArray(s.tool_calls) ? s.tool_calls : [];
      if (tcs.length === 0 && typeof s.content === "string" && s.content.trim().length > 0) {
        finalMsg = s.content.trim();
        finalStepIdx = typeof s.step_index === "number" ? s.step_index : lastUserStep + i;
      }
      // If the latest PLANNER_RESPONSE still has tool_calls or empty content, the final message is not flushed -> fail open.
      break;
    }
  }
  if (!finalMsg || finalStepIdx <= lastUserStep) return;

  for (const s of turnSteps) {
    const c = typeof s.content === "string" ? s.content : "";
    if (
      (s.type === "SYSTEM_MESSAGE" || s.type === "USER_INPUT") &&
      /(?:<SYSTEM_MESSAGE>|finished with result|agent_notification|paseo-message)/i.test(c)
    ) {
      hasSysNotif = true;
    }
  }

  const convHash = crypto.createHash("sha256").update(convId).digest("hex").slice(0, 24);
  const ledgerPath = path.join(paseoHome, "plugin-data", "paseo-smart-router", "agy-exit-gates.d", "ledgers", `${convHash}.jsonl`);

  interface LedgerRow {
    stepIdx?: number | null;
    name?: string;
    ok?: boolean;
    error?: string;
    path?: string;
    cmdSummary?: string;
    mcpServer?: string;
    mcpTool?: string;
    rawPaths?: string[];
  }
  const priorCmds: string[] = [];
  const priorEdits = new Set<string>();
  const turnEdits: Array<{ stepIdx: number; name: string }> = [];
  const turnCmds: Array<{ stepIdx: number; summary: string; ok: boolean; error?: string }> = [];
  const turnMcps: string[] = [];
  let turnReadCount = 0;
  let hasAskCard = false;
  const rawPaths: string[] = [];
  if (Array.isArray(input.workspacePaths)) {
    for (const wp of input.workspacePaths) {
      if (typeof wp === "string" && wp.trim()) rawPaths.push(wp.trim());
    }
  }

  const WRITE_TOOLS = new Set([
    "edit_file",
    "write_file",
    "replace_file_content",
    "multi_replace_file_content",
    "write_to_file",
  ]);

  const TRACKED_TOOLS = new Set([
    "read_file",
    "view_file",
    "edit_file",
    "write_file",
    "replace_file_content",
    "multi_replace_file_content",
    "write_to_file",
    "run_command",
    "call_mcp_tool",
  ]);
  const genericExitCodeByStep = new Map<number, number>();
  for (const s of turnSteps) {
    if (s.type === "GENERIC" && typeof s.step_index === "number" && typeof s.exit_code === "number") {
      genericExitCodeByStep.set(s.step_index, s.exit_code);
    }
  }

  let hasLedger = false;
  let turnLedgerCount = 0;
  try {
    const rawLedger = fs.readFileSync(ledgerPath, "utf8");
    hasLedger = true;
    for (const ln of rawLedger.split("\n")) {
      if (!ln.trim()) continue;
      let row: LedgerRow;
      try {
        row = JSON.parse(ln);
      } catch {
        continue;
      }
      if (Array.isArray(row.rawPaths)) {
        for (const p of row.rawPaths) {
          if (typeof p === "string") rawPaths.push(p);
        }
      }
      const rStep = typeof row.stepIdx === "number" ? row.stepIdx : null;
      if (rStep !== null && rStep > finalStepIdx) continue;
      const inCurrentTurn = rStep === null || rStep >= lastUserStep;
      const name = typeof row.name === "string" ? row.name : "";
      if (!inCurrentTurn) {
        if (WRITE_TOOLS.has(name) && row.path) priorEdits.add(path.basename(row.path));
        if (name === "run_command" && row.ok && row.cmdSummary) priorCmds.push(row.cmdSummary.slice(0, 90));
        continue;
      }
      turnLedgerCount += 1;
      if (name === "read_file" || name === "view_file") {
        turnReadCount += 1;
      } else if (WRITE_TOOLS.has(name) && row.path) {
        turnEdits.push({ stepIdx: rStep ?? 0, name: path.basename(row.path) });
      } else if (name === "run_command" && row.cmdSummary) {
        const transcriptExit = rStep !== null ? genericExitCodeByStep.get(rStep) : undefined;
        const ok = row.ok !== false && (transcriptExit === undefined || transcriptExit === 0);
        const errText = row.error ?? (transcriptExit !== undefined && transcriptExit !== 0 ? `exit ${transcriptExit}` : undefined);
        turnCmds.push({
          stepIdx: rStep ?? 0,
          summary: row.cmdSummary,
          ok,
          error: errText,
        });
      } else if (name === "call_mcp_tool") {
        if (row.mcpTool === "ask_user_async") hasAskCard = true;
        if (row.mcpServer || row.mcpTool) turnMcps.push(`${row.mcpServer ?? ""}.${row.mcpTool ?? ""}`);
      }
    }
  } catch {
    hasLedger = false;
  }

  // H3: If tracked tools executed in this turn according to transcript but PostToolUse recorded zero rows
  // for this turn, treat evidence as unknown and fail open rather than risking a false-steer.
  const turnHadTrackedTranscriptToolCalls = turnSteps.some(
    (s) =>
      s.type === "PLANNER_RESPONSE" &&
      Array.isArray(s.tool_calls) &&
      s.tool_calls.some((tc) => typeof tc?.name === "string" && TRACKED_TOOLS.has(tc.name)),
  );
  if ((!hasLedger || turnLedgerCount === 0) && turnHadTrackedTranscriptToolCalls) return;

  // Deterministic H1 pre-filter (zero length cap!).
  const completionRe =
    /(?:\b(?:verified|passed|all tests pass|tests pass|green|merged|deployed|ready to (?:ship|merge|release)|MEETS BAR|acceptance pass(?:ed)?|shippable|issue closed|task closed)\b|(?:已验证|已通过|全绿|全部通过|跑绿|实机验真|已上线|已完成|已合入|已修复|已落地|已提交|已推送|已核对|已确认|哈希.{0,12}一致|健康状态|运行正常|热更新|验收通过|验收达标|交付完成|正式结单|任务结单|可以合入|可以直接合入|可以直接上线|可以直接交付|具备上线条件|无任何(?:类型|打包|回归|报错)|均无异常))/i;
  const hardSkipRe =
    /(?:(?:^|\n)\s*`?Verdict:?`?\s*needs-attention|(?:^|\n)\s*`?Highest-standard verdict:?`?\s*BELOW BAR|❓\s*待你回复)/i;
  const priorTurns = Math.max(0, userInputCount - 1) + (truncatedStart ? 1 : 0);
  if (hasAskCard || hardSkipRe.test(finalMsg) || !completionRe.test(finalMsg)) return;
  if (turnEdits.length === 0 && turnCmds.length === 0 && (priorTurns > 0 || hasSysNotif)) return;

  // Include background task completions strictly <= finalStepIdx (never future turns!).
  const bgDone: string[] = [];
  for (const s of turnSteps) {
    const sIdx = typeof s.step_index === "number" ? s.step_index : finalStepIdx;
    if (sIdx > finalStepIdx) continue;
    const txt = typeof s.content === "string" ? s.content : "";
    if (!txt.includes("finished with result:")) continue;
    const codeMatch = /Command exited with code (\d+)/.exec(txt);
    bgDone.push(`background task finished -> ${codeMatch ? `exit ${codeMatch[1]}` : "completed"}`);
  }

  const lastEditStep = turnEdits.length > 0 ? Math.max(...turnEdits.map((e) => e.stepIdx)) : -1;
  const cmdsBefore = lastEditStep >= 0 ? turnCmds.filter((c) => c.stepIdx < lastEditStep) : [];
  const cmdsAfter = lastEditStep >= 0 ? turnCmds.filter((c) => c.stepIdx >= lastEditStep) : turnCmds;
  const fmtCmd = (c: { summary: string; ok: boolean; error?: string }) =>
    `- ${c.summary} -> ${c.ok ? "exit 0 (ok)" : `FAILED (${c.error ?? "non-zero"})`}`;

  const summaryParts: string[] = [
    `Session turn #${priorTurns + 1} (prior turns in session: ${priorTurns}; system/subagent notifications in turn: ${hasSysNotif ? 1 : 0})`,
    `Files edited in this turn: ${Array.from(new Set(turnEdits.map((e) => e.name))).join(", ") || "(none)"}`,
    `Files read in this turn: ${turnReadCount}`,
  ];
  if (cmdsBefore.length > 0) {
    summaryParts.push(`Commands run BEFORE last file edit:\n${cmdsBefore.slice(-6).map(fmtCmd).join("\n")}`);
  }
  summaryParts.push(
    `${lastEditStep >= 0 ? "Commands run AFTER last file edit:" : "Commands run in this turn:"}\n` +
      (cmdsAfter.length > 0 ? cmdsAfter.slice(-10).map(fmtCmd).join("\n") : "(none)"),
  );
  if (bgDone.length > 0) {
    summaryParts.push(`Completed background tasks in turn:\n${bgDone.slice(-6).map((b) => `- ${b}`).join("\n")}`);
  }
  if (turnMcps.length > 0) {
    summaryParts.push(`MCP calls in this turn: ${Array.from(new Set(turnMcps)).join(", ")}`);
  }
  if (priorCmds.length > 0 || priorEdits.size > 0) {
    summaryParts.push(
      `Prior session turns summary: edited ${priorEdits.size} files; ${priorCmds.length} prior passing commands` +
        (priorCmds.length > 0 ? ` (recent: ${priorCmds.slice(-8).join("; ")})` : ""),
    );
  }

  const reqPayload = JSON.stringify({
    authToken: ptr.authToken,
    kind: "turn_exit",
    workspacePath: baseCwd,
    rawPaths: Array.from(new Set(rawPaths)).slice(0, 120),
    title: "",
    tags: [],
    parentText: summaryParts.join("\n").slice(0, 16_000),
    targetText: finalMsg.slice(0, 12_000),
    convRef: convHash.slice(0, 12),
    deadlineMs: Date.now() + 2_500,
  });

  const sock = netMod.createConnection({ path: ptr.socketPath });
  let buf = "";
  let settled = false;
  const finish = () => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    try {
      sock.destroy();
    } catch {
      // ignore
    }
  };
  const timer = setTimeout(finish, 2_700);
  sock.on("error", finish);
  sock.on("connect", () => {
    sock.write(`${reqPayload}\n`);
  });
  sock.setEncoding("utf8");
  sock.on("data", (chunk: string) => {
    buf += chunk;
    const nl = buf.indexOf("\n");
    if (nl === -1) return;
    const line = buf.slice(0, nl).trim();
    finish();
    let res: BrokerEvalResponse;
    try {
      res = JSON.parse(line);
    } catch {
      return;
    }
    if (res.status === "ok" && res.triggered === true && res.mode === "enforce") {
      const reason =
        "[SR:EXIT_GATE_EVIDENCE] Exit-gate verification detected a completion or passing-check claim that is unsupported by or contradicted by the observed tool executions in this turn (automatic in-turn verification is capped at once per turn). " +
        "What passes: run the missing post-edit tests, build, live check, or positive-write+readback verification now and report the observed command results; or if a check is genuinely unreachable, report the gap honestly as UNVERIFIED/blocked instead of claiming pass.";
      process.stdout.write(`${JSON.stringify({ decision: "continue", reason })}\n`);
    }
  });
}

export function agyAskCardPreToolUseHook() {
  const nodeProgram = `(${runAskCardPreToolUseHook.toString()})(require("node:fs"),require("node:path"),require("node:net"),require("node:crypto"))`;
  const command =
    'case "${PASEO_AGENT_ID:-}" in (*/*|*..*|"") cat >/dev/null; exit 0;; esac; ' +
    'h="${PASEO_HOME:-${HOME:+${HOME}/.paseo}}"; [ -n "$h" ] || { cat >/dev/null; exit 0; }; ' +
    `d="$h/plugin-data/paseo-smart-router/${AGY_EXIT_GATES_DIRNAME}"; ` +
    'ptr=""; for f in "$d"/inst-*.json; do [ -f "$f" ] && ptr="$f"; done; ' +
    'if [ -z "$ptr" ] || [ -f "$d/optout-ask/$PASEO_AGENT_ID.json" ]; then cat >/dev/null; exit 0; fi; ' +
    `exec env SMART_ROUTER_EXIT_GATE_PTR="$ptr" node -e '${nodeProgram.replaceAll("'", "'\\''")}'`;
  return {
    matcher: "^call_mcp_tool$",
    hooks: [{ type: "command", command, timeout: 6 }],
  } as const;
}

export function agyTurnExitStopHook() {
  const nodeProgram = `(${runTurnExitStopHook.toString()})(require("node:fs"),require("node:path"),require("node:net"),require("node:crypto"))`;
  const command =
    'case "${PASEO_AGENT_ID:-}" in (*/*|*..*|"") cat >/dev/null; exit 0;; esac; ' +
    'h="${PASEO_HOME:-${HOME:+${HOME}/.paseo}}"; [ -n "$h" ] || { cat >/dev/null; exit 0; }; ' +
    `d="$h/plugin-data/paseo-smart-router/${AGY_EXIT_GATES_DIRNAME}"; ` +
    'ptr=""; for f in "$d"/inst-*.json; do [ -f "$f" ] && ptr="$f"; done; ' +
    'if [ -z "$ptr" ] || [ -f "$d/optout-turn/$PASEO_AGENT_ID.json" ]; then cat >/dev/null; exit 0; fi; ' +
    `exec env SMART_ROUTER_EXIT_GATE_PTR="$ptr" node -e '${nodeProgram.replaceAll("'", "'\\''")}'`;
  return {
    type: "command",
    command,
    timeout: 6,
  } as const;
}

export const AGY_EXIT_GATES_HOOK_ENTRY = {
  PreToolUse: [agyRuleReadGuardPreToolUseHook(), agyAskCardPreToolUseHook()],
  PostToolUse: [agyExitGatesPostToolUseHook()],
  Stop: [agyTurnExitStopHook()],
} as const;

export class ExitGateBroker {
  private readonly paseoHome: string;
  private readonly dataDir: string;
  private readonly instanceId: string;
  private readonly authToken: string;
  private readonly checker: PromptChecker;
  private readonly pluginPaseo?: Paseo;
  private readonly logger: Pick<Console, "warn" | "log">;
  private server: net.Server | null = null;
  private socketPath: string | null = null;
  private pointerPath: string | null = null;
  private readonly activeSockets = new Set<net.Socket>();
  private syncChain: Promise<void> = Promise.resolve();
  private generation = 0;
  private policy: ExitGatesPolicyConfig | null = null;
  private disposed = false;

  constructor(options: {
    readonly checker: PromptChecker;
    readonly paseoHome?: string;
    readonly dataDir?: string;
    readonly pluginPaseo?: Paseo;
    readonly logger?: Pick<Console, "warn" | "log">;
  }) {
    this.checker = options.checker;
    this.paseoHome = resolve(options.paseoHome ?? resolvePaseoHome());
    this.dataDir = resolve(options.dataDir ?? join(this.paseoHome, "plugin-data", "paseo-smart-router"));
    this.pluginPaseo = options.pluginPaseo;
    this.logger = options.logger ?? console;
    const stamp = String(Date.now()).padStart(15, "0");
    this.instanceId = `inst-${stamp}-pid-${process.pid}-${randomBytes(6).toString("hex")}`;
    this.authToken = randomBytes(24).toString("hex");
  }

  getRootDir(): string {
    return join(this.dataDir, AGY_EXIT_GATES_DIRNAME);
  }

  getSocketPath(): string | null {
    return this.socketPath;
  }

  getPointerPath(): string | null {
    return this.pointerPath;
  }

  private runSerialized<T>(work: () => Promise<T>): Promise<T> {
    const next = this.syncChain.then(work);
    this.syncChain = next.then(
      () => {},
      () => {},
    );
    return next;
  }

  private logAudit(row: Record<string, unknown>): void {
    const line = `${JSON.stringify({ at: new Date().toISOString(), ...row })}\n`;
    void mkdir(this.dataDir, { recursive: true, mode: 0o700 })
      .then(() => appendFile(join(this.dataDir, "exit-gates.jsonl"), line, { mode: 0o600 }))
      .catch(() => {});
  }

  private async pruneDeadPointers(): Promise<void> {
    let entries: string[];
    try {
      entries = await readdir(this.getRootDir());
    } catch {
      return;
    }
    for (const name of entries) {
      if (name === `${this.instanceId}.json`) continue;
      const m = POINTER_FILE_RE.exec(name);
      if (!m) continue;
      const pid = Number(m[1]);
      if (pid === process.pid || isProcessAlive(pid)) continue;
      await rm(join(this.getRootDir(), name), { force: true }).catch(() => {});
    }
  }

  private async stopServerInternal(): Promise<void> {
    const ptrPath = this.pointerPath;
    this.pointerPath = null;
    if (ptrPath) {
      await rm(ptrPath, { force: true }).catch(() => {});
    }
    for (const sock of this.activeSockets) {
      try {
        sock.destroy();
      } catch {
        // ignore
      }
    }
    this.activeSockets.clear();
    const srv = this.server;
    const sockPath = this.socketPath;
    this.server = null;
    this.socketPath = null;
    if (srv) {
      await new Promise<void>((resolveDone) => {
        try {
          srv.close(() => resolveDone());
        } catch {
          resolveDone();
        }
      });
    }
    if (sockPath) {
      await unlink(sockPath).catch(() => {});
      await rm(dirname(sockPath), { recursive: true, force: true }).catch(() => {});
    }
  }

  private async handleRequest(rawLine: string): Promise<BrokerEvalResponse> {
    if (this.disposed) return { status: "disposed" };
    let parsed: z.output<typeof brokerRequestSchema>;
    try {
      parsed = brokerRequestSchema.parse(JSON.parse(rawLine));
    } catch {
      return { status: "invalid_request" };
    }
    if (!tokenEquals(parsed.authToken, this.authToken)) {
      return { status: "unauthorized" };
    }
    const mode = parsed.kind === "turn_exit" ? (this.policy?.turnExitMode ?? "off") : (this.policy?.askCardMode ?? "off");
    if (mode === "off") return { status: "disabled", mode: "off" };

    // Re-verify live checker readiness & generation; yield priority to existing cross-agent dispatch checks (H4).
    const config = this.checker.local;
    if (!config) return { status: "checker_unavailable", mode };
    if (this.checker.pendingCount > 0) {
      this.logAudit({ event: `${parsed.kind}_check`, status: "busy", mode, convRef: parsed.convRef ?? null });
      return { status: "busy", mode };
    }

    // C1: raw-first path boundary verification before any external upload.
    const allowed = await isRawContextAllowedForUpload(parsed.workspacePath, parsed.rawPaths, config);
    if (!allowed) {
      this.logAudit({
        event: `${parsed.kind}_check`,
        status: "skipped_sensitive_workspace",
        mode,
        convRef: parsed.convRef ?? null,
      });
      return { status: "skipped_sensitive_workspace", mode };
    }

    const predicate = parsed.kind === "turn_exit" ? PRED_TURN_EXIT : PRED_ASK_CARD;
    const now = Date.now();
    const deadlineMs = Math.min(parsed.deadlineMs ?? now + DEFAULT_CHECK_DEADLINE_MS, now + DEFAULT_CHECK_DEADLINE_MS);
    const startGen = this.checker.configGeneration;
    const t0 = Date.now();
    const answer = await this.checker.check({
      id: randomUUID(),
      deadline: deadlineMs / 1000,
      kind: parsed.kind,
      predicates: [predicate],
      target_text: parsed.targetText,
      parent_text: parsed.parentText,
      workspace_path: parsed.workspacePath,
      raw_paths: parsed.rawPaths,
      title: parsed.title,
      tags: parsed.tags,
    });
    const elapsedMs = Date.now() - t0;
    if (this.disposed || this.checker.configGeneration !== startGen) {
      return { status: "stale", mode };
    }
    const rawScore = answer.status === "ok" ? answer.probs?.[predicate] : undefined;
    const validScore = typeof rawScore === "number" && Number.isFinite(rawScore) && rawScore >= 0 && rawScore <= 1;
    const triggered = validScore && rawScore >= EXIT_GATE_THRESHOLD;
    this.logAudit({
      event: `${parsed.kind}_check`,
      status: validScore ? "ok" : answer.status === "ok" ? "invalid" : answer.status,
      mode,
      score: validScore ? Number(rawScore.toFixed(4)) : undefined,
      triggered,
      elapsedMs,
      convRef: parsed.convRef ?? null,
    });
    return validScore
      ? { status: "ok", score: rawScore, triggered, mode }
      : { status: answer.status === "ok" ? "invalid" : answer.status, mode };
  }

  async sync(policy?: ExitGatesPolicyConfig | null): Promise<void> {
    if (this.disposed) return;
    this.policy = policy ?? null;
    this.generation += 1;
    const gen = this.generation;
    await this.runSerialized(async () => {
      if (this.disposed || this.generation !== gen) return;
      const turnExitMode = this.policy?.turnExitMode ?? "off";
      const askCardMode = this.policy?.askCardMode ?? "off";
      // H4: only publish broker pointer when PromptChecker is BOTH active and ready (`local` populated).
      const wantBroker =
        process.platform !== "win32" &&
        Boolean(this.checker.local) &&
        (turnExitMode !== "off" || askCardMode !== "off");

      if (!wantBroker) {
        await this.stopServerInternal();
        return;
      }

      if (!this.server || !this.socketPath) {
        const targetPath = resolveBrokerSocketPath(this.paseoHome);
        const dir = dirname(targetPath);
        await mkdir(dir, { recursive: true, mode: 0o700 });
        const st = await lstat(dir);
        if (st.isSymbolicLink() || !st.isDirectory()) {
          throw new Error(`Refusing unsafe broker socket directory: ${dir}`);
        }
        await unlink(targetPath).catch(() => {});

        const server = net.createServer((socket) => {
          this.activeSockets.add(socket);
          let buf = "";
          let handled = false;
          socket.setTimeout(SOCKET_IO_TIMEOUT_MS);
          const reply = (payload: BrokerEvalResponse) => {
            if (!socket.destroyed && socket.writable) {
              try {
                socket.end(`${JSON.stringify(payload)}\n`);
              } catch {
                // ignore
              }
            }
          };
          socket.setEncoding("utf8");
          socket.on("timeout", () => {
            this.activeSockets.delete(socket);
            try {
              socket.destroy();
            } catch {
              // ignore
            }
          });
          socket.on("close", () => this.activeSockets.delete(socket));
          socket.on("error", () => this.activeSockets.delete(socket));
          socket.on("data", (chunk: string) => {
            if (handled) return;
            buf += chunk;
            if (buf.length > MAX_REQUEST_BYTES) {
              handled = true;
              reply({ status: "payload_too_large" });
              return;
            }
            const nl = buf.indexOf("\n");
            if (nl === -1) return;
            handled = true;
            const line = buf.slice(0, nl).trim();
            buf = "";
            void this.handleRequest(line)
              .then((res) => reply(res))
              .catch(() => reply({ status: "error" }));
          });
        });

        // H4: store references BEFORE listen()/chmod() so concurrent dispose() or chmod failure never leaks a listener.
        this.server = server;
        this.socketPath = targetPath;
        try {
          await new Promise<void>((resolveListen, rejectListen) => {
            server.once("error", rejectListen);
            server.listen(targetPath, () => {
              server.off("error", rejectListen);
              resolveListen();
            });
          });
          await chmod(targetPath, 0o600);
        } catch (err) {
          await this.stopServerInternal();
          throw err;
        }
      }

      if (this.disposed || this.generation !== gen) {
        await this.stopServerInternal();
        return;
      }

      const ptrPath = join(this.getRootDir(), `${this.instanceId}.json`);
      await mkdir(this.getRootDir(), { recursive: true, mode: 0o700 });
      await writeFileAtomicExclusive(
        ptrPath,
        `${JSON.stringify({
          version: 1,
          instanceId: this.instanceId,
          pid: process.pid,
          socketPath: this.socketPath,
          authToken: this.authToken,
          turnExitMode,
          askCardMode,
        })}\n`,
        0o600,
      );
      this.pointerPath = ptrPath;
      await this.pruneDeadPointers();
    });
  }

  private async setOptOutMarkers(agentId: string, flags: { askOptOut: boolean; turnOptOut: boolean }): Promise<void> {
    if (this.disposed || !isSafeAgentId(agentId)) return;
    const root = this.getRootDir();
    const askDir = join(root, "optout-ask");
    const turnDir = join(root, "optout-turn");
    const askPath = join(askDir, `${agentId}.json`);
    const turnPath = join(turnDir, `${agentId}.json`);
    if (flags.askOptOut) {
      await mkdir(askDir, { recursive: true, mode: 0o700 }).catch(() => {});
      await writeFileAtomicExclusive(askPath, '{"optOut":true}\n', 0o600).catch(() => {});
    } else {
      await rm(askPath, { force: true }).catch(() => {});
    }
    if (flags.turnOptOut) {
      await mkdir(turnDir, { recursive: true, mode: 0o700 }).catch(() => {});
      await writeFileAtomicExclusive(turnPath, '{"optOut":true}\n', 0o600).catch(() => {});
    } else {
      await rm(turnPath, { force: true }).catch(() => {});
    }
  }

  async onOpenBefore(
    request: Pick<PluginSessionOpenRequest, "agentId" | "purpose" | "background" | "labels" | "metadata" | "title">,
  ): Promise<void> {
    if (request.purpose !== "interactive" || !isSafeAgentId(request.agentId)) return;
    await this.setOptOutMarkers(
      request.agentId,
      resolveExitGateOptOut({
        metadata: request.metadata,
        labels: request.labels,
        parentAgentId: request.labels?.["paseo.parent-agent-id"] ?? null,
        title: request.title,
        background: request.background,
      }),
    );
  }

  async onAgentHint(agent: PluginHookAgent, paseo: Paseo): Promise<void> {
    if (this.disposed || !isSafeAgentId(agent.id)) return;
    const immediate = resolveExitGateOptOut({
      metadata: agent.metadata,
      parentAgentId: agent.parentAgentId,
      title: agent.title,
      background: agent.background,
    });
    if (immediate.askOptOut && immediate.turnOptOut) {
      await this.setOptOutMarkers(agent.id, immediate);
      return;
    }
    const modeActive =
      (this.policy?.turnExitMode ?? "off") !== "off" || (this.policy?.askCardMode ?? "off") !== "off";
    if (!modeActive) {
      if (immediate.turnOptOut) await this.setOptOutMarkers(agent.id, immediate);
      return;
    }
    const refreshed = (await paseo.agents.ref(agent.id).refresh().catch(() => null))?.agent;
    if (!refreshed || refreshed.id !== agent.id) {
      await this.setOptOutMarkers(agent.id, immediate);
      return;
    }
    await this.setOptOutMarkers(
      agent.id,
      resolveExitGateOptOut({
        metadata: refreshed.metadata as Record<string, unknown> | null | undefined,
        labels: refreshed.labels as Record<string, string> | null | undefined,
        parentAgentId: refreshed.labels?.["paseo.parent-agent-id"] ?? agent.parentAgentId ?? null,
        title: refreshed.title,
        background: refreshed.background,
        internal: (refreshed as { internal?: boolean }).internal,
      }),
    );
  }

  async onAgentArchived(agentId: string): Promise<void> {
    if (this.disposed || !isSafeAgentId(agentId)) return;
    await this.setOptOutMarkers(agentId, { askOptOut: false, turnOptOut: false });
  }

  /**
   * H2: Non-Antigravity Paseo sessions (Claude Code, Codex, OMP) observe completed turns read-only
   * and append a non-intrusive timeline hint on false-green hits—never calling `handle.send()`
   * asynchronously after `agent.turn.after` so zero human-message or recovery collisions occur.
   */
  async observeNonAgyTurnAfter(
    paseo: Paseo,
    agent: PluginHookAgent,
    outcome: PluginTurnOutcome,
    turnId: string | null | undefined,
  ): Promise<void> {
    if (this.disposed || outcome.kind !== "completed" || !turnId) return;
    const mode = this.policy?.turnExitMode ?? "off";
    if (mode === "off") return;
    if (isAntigravityFamily(agent.provider)) return;
    if (isHiddenHelperAgent(agent) || residentBot({ metadata: agent.metadata, parentAgentId: agent.parentAgentId })) {
      return;
    }
    if (agent.title && RSI_TITLE_RE.test(agent.title)) return;
    if (agent.metadata?.[EXIT_GATE_OPT_OUT_METADATA_KEY] === true) return;
    const config = this.checker.local;
    if (!config || this.checker.pendingCount > 0) return;

    const handle = paseo.agents.ref(agent.id);
    const live = (await handle.refresh().catch(() => null))?.agent;
    if (!live || live.archivedAt) return;
    if (
      live.labels?.[EXIT_GATE_OPT_OUT_LABEL_KEY] === "true" ||
      live.labels?.["workflow.canary"] === "true" ||
      live.labels?.["autonomous_rsi"] === "true" ||
      residentBot({ metadata: live.metadata as Record<string, unknown> | null | undefined, labels: live.labels, parentAgentId: agent.parentAgentId })
    ) {
      return;
    }

    const page = await handle.timeline.refetch({ direction: "tail", limit: 2, wholeTurns: true }).catch(() => null);
    if (!page || page.error || page.gap || page.staleCursor) return;

    const turnEntries = page.entries.filter((e) => e.turnId === turnId);
    const priorEntries = page.entries.filter((e) => e.turnId !== turnId);
    if (turnEntries.length === 0) return;

    let finalMsg = "";
    let hasAskCard = false;
    const edits: string[] = [];
    const cmds: string[] = [];
    const rawPaths: string[] = [];

    for (const row of turnEntries) {
      const item = row.item as Record<string, unknown>;
      if (item.type === "assistant_message" && typeof item.text === "string" && item.text.trim()) {
        finalMsg = item.text.trim();
      } else if (item.type === "tool_call") {
        const name = String(item.name ?? "");
        const mcp = item.mcp as { server?: string; tool?: string } | undefined;
        if (mcp?.tool === "ask_user_async" || name.includes("ask_user_async")) hasAskCard = true;
        const detail = item.detail as Record<string, unknown> | undefined;
        const inputObj = detail?.input as Record<string, unknown> | undefined;
        const status = item.error ? `FAILED (${String(item.error).slice(0, 120)})` : String(item.status ?? "ok");
        const p =
          (typeof inputObj?.Path === "string" && inputObj.Path) ||
          (typeof inputObj?.file_path === "string" && inputObj.file_path) ||
          (typeof inputObj?.path === "string" && inputObj.path) ||
          "";
        if (p) rawPaths.push(p);
        if (/(?:edit|write|replace)/i.test(name) && p) {
          edits.push(p.split("/").pop() ?? p);
        } else if (/(?:bash|shell|exec|command|run_command)/i.test(name)) {
          const cmd = String(inputObj?.CommandLine ?? inputObj?.command ?? inputObj?.cmd ?? name).slice(0, 220);
          cmds.push(`- ${cmd} -> ${status}`);
        }
      }
    }

    if (
      !shouldEvaluateTurnExit({
        finalMessage: finalMsg,
        hasAskCard,
        editsCount: edits.length,
        commandsCount: cmds.length,
        priorTurns: priorEntries.length > 0 ? 1 : 0,
        hasSystemNotification: false,
      })
    ) {
      return;
    }

    const allowed = await isRawContextAllowedForUpload(agent.cwd, rawPaths, config);
    if (!allowed) {
      this.logAudit({ event: "turn_exit_check", engine: agent.provider, status: "skipped_sensitive_workspace", mode });
      return;
    }

    const toolSummary = [
      `Files edited in this turn: ${Array.from(new Set(edits)).join(", ") || "(none)"}`,
      `Commands run in this turn:\n${cmds.slice(-10).join("\n") || "(none)"}`,
      `Prior turns observed in tail window: ${priorEntries.length > 0 ? "yes" : "none"}`,
    ].join("\n");

    const ref = createHash("sha256").update(`${agent.id}\n${turnId}`).digest("hex").slice(0, 16);
    const t0 = Date.now();
    const answer = await this.checker.check({
      id: randomUUID(),
      deadline: (Date.now() + DEFAULT_CHECK_DEADLINE_MS) / 1000,
      kind: "turn_exit",
      predicates: [PRED_TURN_EXIT],
      target_text: finalMsg.slice(0, 12_000),
      parent_text: toolSummary,
      workspace_path: agent.cwd,
      raw_paths: rawPaths,
      title: agent.title ?? "",
      tags: [],
    });
    const elapsedMs = Date.now() - t0;
    const score = answer.status === "ok" ? answer.probs?.[PRED_TURN_EXIT] : undefined;
    const valid = typeof score === "number" && Number.isFinite(score) && score >= 0 && score <= 1;
    const triggered = valid && score >= EXIT_GATE_THRESHOLD;

    let notice: "appended" | "failed" | undefined;
    if (triggered && mode === "enforce") {
      try {
        const writer = (this.pluginPaseo ?? paseo).agents.ref(agent.id);
        await writer.timeline.append({
          type: "plugin",
          kind: "exit-gate",
          version: 1,
          id: ref,
          data: { hint: "结单宣称可能缺少本轮工具执行佐证，请复核实际运行命令与退出结果" },
        });
        notice = "appended";
      } catch {
        notice = "failed";
      }
    }
    this.logAudit({
      event: "turn_exit_check",
      engine: agent.provider,
      ref,
      mode,
      status: valid ? "ok" : answer.status === "ok" ? "invalid" : answer.status,
      score: valid ? Number(score.toFixed(4)) : undefined,
      triggered,
      notice,
      elapsedMs,
    });
  }

  dispose(): void {
    this.disposed = true;
    this.generation += 1;
    const ptrPath = this.pointerPath;
    this.pointerPath = null;
    if (ptrPath) {
      try {
        unlinkSync(ptrPath);
      } catch {
        // ignore
      }
    }
    for (const sock of this.activeSockets) {
      try {
        sock.destroy();
      } catch {
        // ignore
      }
    }
    this.activeSockets.clear();
    const srv = this.server;
    const sockPath = this.socketPath;
    this.server = null;
    this.socketPath = null;
    if (srv) {
      try {
        srv.close();
      } catch {
        // ignore
      }
    }
    if (sockPath) {
      try {
        unlinkSync(sockPath);
      } catch {
        // ignore
      }
      try {
        rmSync(dirname(sockPath), { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  }
}
