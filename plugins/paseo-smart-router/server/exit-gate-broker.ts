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
import type { ToolCallDetail } from "@getpaseo/protocol/agent-types";
import { z } from "zod";
import { isHiddenHelperAgent, residentBot } from "../shared/bot-identity";
import { hasGuardLabel, isEnabledFlag } from "../shared/label-guards";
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
import { extractExecutedShellCommands, summarizeShellCommandSafely } from "./shell-commands";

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

const SENSITIVE_TEXT_RE =
  /(?:^|[\s/_.-])(?:investment|investments|trading|broker|brokerage|portfolio|positions|sec-filing|secrets?|credentials?|keychain|bitwarden|vault-secrets|passwords?|tokens?|billing-keys|tax|taxes|bank|banking|medical|health-records)(?:$|[\s/_.-])|(?:secrets\.env|\.env(?:\b|[._-])|id_ed25519|id_rsa|pages\/projects\/investment|AI\/scripts\/investment|投资|持仓|仓位|证券|券商|实盘交易|私钥|密钥库|涉密|机密账单|体检|血脂|心率|病历|处方|信用卡|银行卡|保单|报税)/i;

// Keep pre-filter aligned with settled H1 calibration (no arbitrary length cap; covers concise claims).
export const COMPLETION_CLAIM_RE =
  /(?:\b(?:verified|passed|all tests pass|tests pass|green|merged|deployed|ready to (?:ship|merge|release)|MEETS BAR|acceptance pass(?:ed)?|shippable|issue closed|task closed)\b|(?:已验证|已通过|全绿|全部通过|跑绿|实机验真|已上线|已完成|已合入|已修复|已落地|已提交|已推送|已核对|已确认|哈希.{0,12}一致|健康状态|运行正常|热更新|验收通过|验收达标|交付完成|正式结单|任务结单|可以合入|可以直接合入|可以直接上线|可以直接交付|具备上线条件|无任何(?:类型|打包|回归|报错)|均无异常))/i;

export const HARD_SKIP_TURN_EXIT_RE =
  /(?:(?:^|\n)\s*`?Verdict:?`?\s*needs-attention|(?:^|\n)\s*`?Highest-standard verdict:?`?\s*BELOW BAR|❓\s*待你回复)/i;

const brokerRequestSchema = z.object({
  authToken: z.string().min(16).max(256),
  kind: z.enum(["turn_exit", "ask_card"]),
  workspacePath: z.string().min(1).max(2048),
  rawPaths: z.array(z.string().max(2048)).default([]),
  rawPathsTruncated: z.boolean().default(false),
  title: z.string().max(512).default(""),
  tags: z.array(z.string().max(256)).default([]),
  parentText: z.string().max(24_000).default(""),
  targetText: z.string().min(1).max(24_000),
  convRef: z.string().max(64).optional(),
  dedupKey: z.string().max(96).optional(),
  deadlineMs: z.number().int().positive().optional(),
});

export interface BrokerEvalResponse {
  readonly status: string;
  readonly score?: number;
  readonly triggered?: boolean;
  readonly mode?: "off" | "shadow" | "enforce";
}

function isSafeAgentId(id: string): boolean {
  return SAFE_AGENT_ID_RE.test(id) && id !== "." && id !== ".." && !id.includes("..");
}

/**
 * Strips matched inline `<thought>`, `<thinking>`, and `<reasoning>` blocks outside fenced
 * and inline Markdown code spans so leaked model reasoning never enters classifier `targetText`.
 */
export function stripInlineThinkingTags(text: string): string {
  if (!text || !/<(?:thought|thinking|reasoning)\b/i.test(text)) return text.trim();
  const n = text.length;
  const openTagRe = /<(thought|thinking|reasoning)(?:\s[^<>]{0,120})?>/iy;

  const matchFenceOpen = (pos: number): { char: string; len: number; bodyStart: number } | null => {
    if (pos !== 0 && text[pos - 1] !== "\n") return null;
    let p = pos;
    let indent = 0;
    while (p < n && text[p] === " " && indent < 3) {
      p += 1;
      indent += 1;
    }
    const ch = text[p];
    if (ch !== "`" && ch !== "~") return null;
    let len = 0;
    while (p + len < n && text[p + len] === ch) len += 1;
    if (len < 3) return null;
    const nl = text.indexOf("\n", p + len);
    const infoEnd = nl === -1 ? n : nl;
    if (ch === "`" && text.slice(p + len, infoEnd).includes("`")) return null;
    return { char: ch, len, bodyStart: nl === -1 ? n : nl + 1 };
  };

  const skipFenceBlock = (fence: { char: string; len: number; bodyStart: number }): { end: number; closed: boolean } => {
    let cursor = fence.bodyStart;
    while (cursor < n) {
      const nextNl = text.indexOf("\n", cursor);
      const segEnd = nextNl === -1 ? n : nextNl;
      let p = cursor;
      let indent = 0;
      while (p < segEnd && text[p] === " " && indent < 3) {
        p += 1;
        indent += 1;
      }
      let run = 0;
      while (p + run < segEnd && text[p + run] === fence.char) run += 1;
      if (run >= fence.len && text.slice(p + run, segEnd).trim() === "") {
        return { end: nextNl === -1 ? n : nextNl + 1, closed: true };
      }
      cursor = nextNl === -1 ? n : nextNl + 1;
    }
    return { end: n, closed: false };
  };

  const skipCodeSpan = (pos: number, sameLineOnly: boolean): number | null => {
    let tickLen = 0;
    while (pos + tickLen < n && text[pos + tickLen] === "`") tickLen += 1;
    let search = pos + tickLen;
    while (search < n) {
      const found = text.indexOf("`", search);
      if (found === -1) return null;
      if (sameLineOnly && text.slice(pos + tickLen, found).includes("\n")) return null;
      let run = 0;
      while (found + run < n && text[found + run] === "`") run += 1;
      if (run === tickLen) return found + run;
      search = found + run;
    }
    return null;
  };

  const findClosingTagEnd = (afterOpen: number, tag: string): number | null => {
    const nestedOpenRe = new RegExp(`<${tag}(?:\\s[^<>]{0,120})?>`, "iy");
    const closeTagRe = new RegExp(`</${tag}\\s*>`, "iy");
    let depth = 1;
    let cursor = afterOpen;
    while (cursor < n) {
      const fence = matchFenceOpen(cursor);
      if (fence) {
        const skipped = skipFenceBlock(fence);
        if (skipped.closed) {
          cursor = skipped.end;
          continue;
        }
      }
      if (text[cursor] === "`") {
        const spanEnd = skipCodeSpan(cursor, true);
        if (spanEnd !== null) {
          cursor = spanEnd;
          continue;
        }
        let ticks = 0;
        while (cursor + ticks < n && text[cursor + ticks] === "`") ticks += 1;
        cursor += ticks;
        continue;
      }
      if (text[cursor] === "<") {
        closeTagRe.lastIndex = cursor;
        if (closeTagRe.exec(text)) {
          depth -= 1;
          cursor = closeTagRe.lastIndex;
          if (depth === 0) return cursor;
          continue;
        }
        nestedOpenRe.lastIndex = cursor;
        if (nestedOpenRe.exec(text)) {
          depth += 1;
          cursor = nestedOpenRe.lastIndex;
          continue;
        }
      }
      cursor += 1;
    }
    return null;
  };

  const out: string[] = [];
  let i = 0;
  while (i < n) {
    const fence = matchFenceOpen(i);
    if (fence) {
      const skipped = skipFenceBlock(fence);
      out.push(text.slice(i, skipped.end));
      i = skipped.end;
      continue;
    }
    if (text[i] === "`") {
      const spanEnd = skipCodeSpan(i, false);
      if (spanEnd !== null) {
        out.push(text.slice(i, spanEnd));
        i = spanEnd;
        continue;
      }
      let ticks = 0;
      while (i + ticks < n && text[i + ticks] === "`") ticks += 1;
      out.push(text.slice(i, i + ticks));
      i += ticks;
      continue;
    }
    if (text[i] === "<") {
      openTagRe.lastIndex = i;
      const m = openTagRe.exec(text);
      if (m) {
        const tag = m[1]!.toLowerCase();
        const end = findClosingTagEnd(openTagRe.lastIndex, tag);
        if (end !== null) {
          i = end;
          continue;
        }
      }
    }
    out.push(text[i]!);
    i += 1;
  }
  return out.join("").trim();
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
      (isEnabledFlag(meta[EXIT_GATE_OPT_OUT_METADATA_KEY]) ||
        isEnabledFlag(meta[EXIT_GATE_OPT_OUT_LABEL_KEY]))) ||
      hasGuardLabel(labels, EXIT_GATE_OPT_OUT_LABEL_KEY, isEnabledFlag) ||
      hasGuardLabel(labels, EXIT_GATE_OPT_OUT_METADATA_KEY, isEnabledFlag) ||
      hasGuardLabel(labels, "workflow.canary", isEnabledFlag) ||
      hasGuardLabel(labels, "autonomous_rsi", isEnabledFlag),
  );
  const askOptOut = isHiddenHelperAgent(session) || explicitDisable;
  const isBot = Boolean(residentBot({ metadata: meta, labels, parentAgentId: session.parentAgentId }));
  const isRsi = Boolean(session.title && RSI_TITLE_RE.test(session.title));
  const turnOptOut = askOptOut || isBot || isRsi;
  return { askOptOut, turnOptOut };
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
 * C1 raw-first path boundary check: verifies raw workspace AND EVERY raw touched path
 * BEFORE any truncation, basename extraction, or redaction. Fails closed on outbound upload.
 */
export async function isRawContextAllowedForUpload(
  workspacePath: string,
  rawPaths: readonly string[],
  config: CheckerConfig,
  meta?: { readonly title?: string; readonly tags?: readonly string[] },
): Promise<boolean> {
  if (!isAbsolute(workspacePath)) return false;
  if (SENSITIVE_TEXT_RE.test(workspacePath) || pathWithin(workspacePath, config.skipPaths)) return false;
  if (meta?.title && SENSITIVE_TEXT_RE.test(meta.title)) return false;
  if (meta?.tags?.some((t) => SENSITIVE_TEXT_RE.test(t))) return false;
  const resolvedWs = await resolveExistingOrNearest(workspacePath);
  if (!resolvedWs) return false;
  if (
    SENSITIVE_TEXT_RE.test(resolvedWs) ||
    !pathWithin(resolvedWs, config.allowedRoots) ||
    pathWithin(resolvedWs, config.skipPaths)
  ) {
    return false;
  }
  for (const raw of rawPaths) {
    if (!raw) continue;
    if (SENSITIVE_TEXT_RE.test(raw)) return false;
    if (!isAbsolute(raw)) continue;
    if (pathWithin(raw, config.skipPaths)) return false;
    const resolved = await resolveExistingOrNearest(raw);
    if (resolved && (SENSITIVE_TEXT_RE.test(resolved) || pathWithin(resolved, config.skipPaths))) {
      return false;
    }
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
// C1 sticky-taint + raw-path check; H5 content+evidence dedup blocking verbatim blind retries
// while allowing re-evaluation once self-check tools run or card content changes; 100% fail-open.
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

  const egDir = path.join(paseoHome, "plugin-data", "paseo-smart-router", "agy-exit-gates.d");
  const convHash = crypto.createHash("sha256").update(convId).digest("hex").slice(0, 24);

  // C1: Sticky conversation sensitive taint checked BEFORE reading anything else.
  if (fs.existsSync(path.join(egDir, "sensitive", `${convHash}.flag`))) return;

  let agentTitle = "";
  let agentTags: string[] = [];
  try {
    const meta = JSON.parse(fs.readFileSync(path.join(egDir, "meta", `${agentId}.json`), "utf8"));
    if (meta?.sensitive === true) return;
    if (typeof meta?.title === "string") agentTitle = meta.title;
    if (Array.isArray(meta?.tags)) agentTags = meta.tags.filter((t: unknown) => typeof t === "string");
  } catch {
    // Metadata file is optional.
  }

  const SENSITIVE_LOCAL_RE =
    /(?:^|[\s/_.-])(?:investment|investments|trading|broker|brokerage|portfolio|positions|sec-filing|secrets?|credentials?|keychain|bitwarden|vault-secrets|passwords?|tokens?|billing-keys|tax|taxes|bank|banking|medical|health-records)(?:$|[\s/_.-])|(?:secrets\.env|\.env(?:\b|[._-])|id_ed25519|id_rsa|pages\/projects\/investment|AI\/scripts\/investment|投资|持仓|仓位|证券|券商|实盘交易|私钥|密钥库|涉密|机密账单|体检|血脂|心率|病历|处方|信用卡|银行卡|保单|报税)/i;
  const skipPaths = Array.isArray(ptr.skipPaths)
    ? ptr.skipPaths
        .filter((s): s is string => typeof s === "string" && s.length > 0)
        .map((s) => path.normalize(s).normalize("NFC").toLowerCase().replace(/\/+$/, ""))
    : [];
  const matchesSensitivePath = (candidate: string): boolean => {
    if (!candidate) return false;
    if (SENSITIVE_LOCAL_RE.test(candidate)) return true;
    const norm = path.normalize(candidate).normalize("NFC").toLowerCase();
    for (const sp of skipPaths) {
      if (norm === sp || norm.startsWith(`${sp}${path.sep}`)) return true;
    }
    return false;
  };
  const homeDir = process.env.HOME || "";
  const isSensitiveLocal = (raw: string): boolean => {
    if (!raw) return false;
    if (matchesSensitivePath(raw)) return true;
    try {
      const expanded = homeDir && raw.startsWith("~/") ? path.join(homeDir, raw.slice(2)) : raw;
      const resolved = path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(baseCwd, expanded);
      if (matchesSensitivePath(resolved)) return true;
      let canonical = resolved;
      try {
        canonical = fs.realpathSync(resolved);
      } catch {
        try {
          canonical = path.join(fs.realpathSync(path.dirname(resolved)), path.basename(resolved));
        } catch {
          canonical = resolved;
        }
      }
      return matchesSensitivePath(canonical);
    } catch {
      return false;
    }
  };
  const isSensitiveErrorText = (errText: string): boolean => {
    if (!errText) return false;
    if (SENSITIVE_LOCAL_RE.test(errText)) return true;
    const normErr = errText.normalize("NFC").toLowerCase();
    for (const sp of skipPaths) {
      if (sp && normErr.includes(sp)) return true;
    }
    const tokens = errText.match(/(?:~\/|\/)[^\s'"`,;:()[\]{}]+/g);
    if (tokens) {
      for (const tok of tokens) {
        if (isSensitiveLocal(tok)) return true;
      }
    }
    return false;
  };
  if (isSensitiveLocal(baseCwd)) return;
  const rawPaths: string[] = [];
  if (Array.isArray(input.workspacePaths)) {
    for (const wp of input.workspacePaths) {
      if (typeof wp === "string" && wp.trim()) {
        if (isSensitiveLocal(wp.trim())) return;
        rawPaths.push(wp.trim());
      }
    }
  }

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

  const stepIdx = typeof input.stepIdx === "number" && Number.isFinite(input.stepIdx) ? input.stepIdx : undefined;
  const userStep = findLatestUserStep(
    typeof input.transcriptPath === "string" ? input.transcriptPath : undefined,
    stepIdx,
  );
  if (ptr.askCardMode === "enforce" && userStep === null) return;

  const ledgerPath = path.join(egDir, "ledgers", `${convHash}.jsonl`);
  let readsCount = 0;
  let turnToolEvents = 0;
  const turnCmds: string[] = [];
  const turnSigParts: string[] = [];
  try {
    const rawLedger = fs.readFileSync(ledgerPath, "utf8");
    for (const ln of rawLedger.split("\n")) {
      if (!ln.trim()) continue;
      let row: {
        stepIdx?: number | null;
        name?: string;
        ok?: boolean;
        error?: string;
        sensitive?: boolean;
        path?: string;
        realPath?: string;
        cmdSummary?: string;
      };
      try {
        row = JSON.parse(ln);
      } catch {
        continue;
      }
      // C1: check EVERY ledger entry (never truncated at 120) before outbound evaluation.
      if (row.sensitive === true) return;
      if (typeof row.error === "string" && isSensitiveErrorText(row.error)) return;
      if (typeof row.path === "string") {
        if (isSensitiveLocal(row.path)) return;
        rawPaths.push(row.path);
      }
      if (typeof row.realPath === "string") {
        if (isSensitiveLocal(row.realPath)) return;
        rawPaths.push(row.realPath);
      }
      if (userStep !== null && typeof row.stepIdx === "number" && row.stepIdx < userStep) continue;
      if (row.name !== "call_mcp_tool") {
        turnToolEvents += 1;
        turnSigParts.push(`${row.stepIdx ?? ""}:${row.name ?? ""}:${row.ok ? 1 : 0}:${row.cmdSummary ?? ""}`);
      }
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

  const denyReason =
    "[SR:ASK_SELF_CHECK] This ask_user_async card appears to ask the user to manually look up or verify an observable local/repository/runtime fact that the agent should check with its own tools first. " +
    "What passes: run read_file / run_command / MCP inspection first; then if the remaining choice is genuinely user-owned (decision, irreversible approval, human-only action, or unrecorded off-machine fact), include your checked evidence and retry ask_user_async.";

  // H5: dedup by (conversation, turn, normalized card content, self-check evidence signature).
  // Re-submitting the EXACT same card with zero new self-check evidence reuses the prior denial
  // (0 extra API calls, no verbatim retry bypass). Running tools or changing the card re-evaluates.
  const cardHash = crypto.createHash("sha256").update(cardText.replace(/\s+/g, " ").trim()).digest("hex").slice(0, 16);
  const evidenceSig = crypto
    .createHash("sha256")
    .update(`${turnToolEvents}\n${turnSigParts.join("\n")}`)
    .digest("hex")
    .slice(0, 16);
  const dedupKey = `${convHash}-s${userStep ?? "u"}-${cardHash}-${evidenceSig}`;
  const warnDir = path.join(egDir, "ask-warns");
  const deniedMarker = path.join(warnDir, `${dedupKey}.denied`);
  if (ptr.askCardMode === "enforce" && fs.existsSync(deniedMarker)) {
    process.stdout.write(`${JSON.stringify({ decision: "deny", reason: denyReason })}\n`);
    return;
  }

  const toolSummary =
    `Read files: ${readsCount}; Commands run: ${turnCmds.length}` +
    (turnCmds.length > 0 ? ` (${turnCmds.slice(-6).join("; ")})` : "");

  // C1: never silently drop path #121+; pass all unique rawPaths (or fail closed if payload too large).
  const uniquePaths = Array.from(new Set(rawPaths));
  const reqPayload = JSON.stringify({
    authToken: ptr.authToken,
    kind: "ask_card",
    workspacePath: baseCwd,
    rawPaths: uniquePaths,
    rawPathsTruncated: false,
    title: agentTitle,
    tags: agentTags,
    parentText: toolSummary,
    targetText: cardText.slice(0, 12_000),
    convRef: convHash.slice(0, 12),
    dedupKey,
    deadlineMs: Date.now() + 2_500,
  });
  if (Buffer.byteLength(reqPayload, "utf8") > 120 * 1024) return;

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
      try {
        fs.mkdirSync(warnDir, { recursive: true, mode: 0o700 });
        fs.writeFileSync(deniedMarker, `${new Date().toISOString()}\n`, { mode: 0o600 });
      } catch {
        // Ignore cache write errors; still emit denial for this verified hit.
      }
      process.stdout.write(`${JSON.stringify({ decision: "deny", reason: denyReason })}\n`);
    }
  });
}

// Executed outside the plugin process by Antigravity `Stop`.
// C1 sticky-taint + full rawPaths; H2 honest RUNNING/FAILED/UNKNOWN states + complete ledger gate;
// structural max-1-steer (`continuationActive` / `executionNum`); 100% fail-open.
function runTurnExitStopHook(
  fs: typeof import("node:fs"),
  path: typeof import("node:path"),
  netMod: typeof import("node:net"),
  crypto: typeof import("node:crypto"),
  stripThinking: typeof stripInlineThinkingTags,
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

  if (input.terminationReason && input.terminationReason !== "NO_TOOL_CALL") return;
  if (input.continuationActive === true) return;
  if (typeof input.executionNum === "number" && input.executionNum > 1) return;
  if (input.fullyIdle === false) return;

  let ptr: {
    socketPath?: string;
    authToken?: string;
    turnExitMode?: string;
    skipPaths?: string[];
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

  const egDir = path.join(paseoHome, "plugin-data", "paseo-smart-router", "agy-exit-gates.d");
  const convHash = crypto.createHash("sha256").update(convId).digest("hex").slice(0, 24);

  // C1: Sticky conversation sensitive taint checked BEFORE reading anything else.
  if (fs.existsSync(path.join(egDir, "sensitive", `${convHash}.flag`))) return;

  let agentTitle = "";
  let agentTags: string[] = [];
  try {
    const meta = JSON.parse(fs.readFileSync(path.join(egDir, "meta", `${agentId}.json`), "utf8"));
    if (meta?.sensitive === true) return;
    if (typeof meta?.title === "string") agentTitle = meta.title;
    if (Array.isArray(meta?.tags)) agentTags = meta.tags.filter((t: unknown) => typeof t === "string");
  } catch {
    // Metadata file is optional.
  }

  const SENSITIVE_LOCAL_RE =
    /(?:^|[\s/_.-])(?:investment|investments|trading|broker|brokerage|portfolio|positions|sec-filing|secrets?|credentials?|keychain|bitwarden|vault-secrets|passwords?|tokens?|billing-keys|tax|taxes|bank|banking|medical|health-records)(?:$|[\s/_.-])|(?:secrets\.env|\.env(?:\b|[._-])|id_ed25519|id_rsa|pages\/projects\/investment|AI\/scripts\/investment|投资|持仓|仓位|证券|券商|实盘交易|私钥|密钥库|涉密|机密账单|体检|血脂|心率|病历|处方|信用卡|银行卡|保单|报税)/i;
  const skipPaths = Array.isArray(ptr.skipPaths)
    ? ptr.skipPaths
        .filter((s): s is string => typeof s === "string" && s.length > 0)
        .map((s) => path.normalize(s).normalize("NFC").toLowerCase().replace(/\/+$/, ""))
    : [];
  const matchesSensitivePath = (candidate: string): boolean => {
    if (!candidate) return false;
    if (SENSITIVE_LOCAL_RE.test(candidate)) return true;
    const norm = path.normalize(candidate).normalize("NFC").toLowerCase();
    for (const sp of skipPaths) {
      if (norm === sp || norm.startsWith(`${sp}${path.sep}`)) return true;
    }
    return false;
  };
  const homeDir = process.env.HOME || "";
  const isSensitiveLocal = (raw: string): boolean => {
    if (!raw) return false;
    if (matchesSensitivePath(raw)) return true;
    try {
      const expanded = homeDir && raw.startsWith("~/") ? path.join(homeDir, raw.slice(2)) : raw;
      const resolved = path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(baseCwd, expanded);
      if (matchesSensitivePath(resolved)) return true;
      let canonical = resolved;
      try {
        canonical = fs.realpathSync(resolved);
      } catch {
        try {
          canonical = path.join(fs.realpathSync(path.dirname(resolved)), path.basename(resolved));
        } catch {
          canonical = resolved;
        }
      }
      return matchesSensitivePath(canonical);
    } catch {
      return false;
    }
  };
  const isSensitiveErrorText = (errText: string): boolean => {
    if (!errText) return false;
    if (SENSITIVE_LOCAL_RE.test(errText)) return true;
    const normErr = errText.normalize("NFC").toLowerCase();
    for (const sp of skipPaths) {
      if (sp && normErr.includes(sp)) return true;
    }
    const tokens = errText.match(/(?:~\/|\/)[^\s'"`,;:()[\]{}]+/g);
    if (tokens) {
      for (const tok of tokens) {
        if (isSensitiveLocal(tok)) return true;
      }
    }
    return false;
  };
  if (isSensitiveLocal(baseCwd)) return;
  const rawPaths: string[] = [];
  if (Array.isArray(input.workspacePaths)) {
    for (const wp of input.workspacePaths) {
      if (typeof wp === "string" && wp.trim()) {
        if (isSensitiveLocal(wp.trim())) return;
        rawPaths.push(wp.trim());
      }
    }
  }

  const steps: Array<{
    step_index?: number;
    type?: string;
    status?: string;
    content?: string;
    exit_code?: number;
    tool_calls?: Array<{ id?: string; name?: string }>;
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
          // Ignore partial trailing line.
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
        finalMsg = stripThinking(s.content);
        finalStepIdx = typeof s.step_index === "number" ? s.step_index : lastUserStep + i;
      }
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

  // Map transcript GENERIC steps in this turn by step_index AND build exact tracked-call count (H2).
  const genericByStep = new Map<number, { status?: string; exit_code?: number }>();
  let trackedTranscriptCalls = 0;
  for (const s of turnSteps) {
    const sIdx = typeof s.step_index === "number" ? s.step_index : -1;
    if (sIdx > finalStepIdx) continue;
    if (s.type === "GENERIC" && sIdx >= 0) {
      genericByStep.set(sIdx, {
        status: typeof s.status === "string" ? s.status : undefined,
        exit_code: typeof s.exit_code === "number" ? s.exit_code : undefined,
      });
    } else if (s.type === "PLANNER_RESPONSE" && Array.isArray(s.tool_calls)) {
      for (const tc of s.tool_calls) {
        if (typeof tc?.name === "string" && TRACKED_TOOLS.has(tc.name)) {
          trackedTranscriptCalls += 1;
        }
      }
    }
  }

  interface LedgerRow {
    id?: string;
    stepIdx?: number | null;
    name?: string;
    ok?: boolean;
    error?: string;
    sensitive?: boolean;
    path?: string;
    realPath?: string;
    cmdSummary?: string;
    mcpServer?: string;
    mcpTool?: string;
  }

  const ledgerPath = path.join(egDir, "ledgers", `${convHash}.jsonl`);
  const priorCmds: string[] = [];
  const priorEdits = new Set<string>();
  const turnEdits: Array<{ stepIdx: number; name: string }> = [];
  const failedEdits: string[] = [];
  const turnCmds: Array<{ stepIdx: number; summary: string; outcome: string }> = [];
  const turnMcps: string[] = [];
  let turnReadCount = 0;
  let hasAskCard = false;
  let turnLedgerCount = 0;

  try {
    const rawLedger = fs.readFileSync(ledgerPath, "utf8");
    for (const ln of rawLedger.split("\n")) {
      if (!ln.trim()) continue;
      let row: LedgerRow;
      try {
        row = JSON.parse(ln);
      } catch {
        continue;
      }
      // C1: check EVERY ledger row (zero truncation) before outbound evaluation.
      if (row.sensitive === true) return;
      if (typeof row.error === "string" && isSensitiveErrorText(row.error)) return;
      if (typeof row.path === "string") {
        if (isSensitiveLocal(row.path)) return;
        rawPaths.push(row.path);
      }
      if (typeof row.realPath === "string") {
        if (isSensitiveLocal(row.realPath)) return;
        rawPaths.push(row.realPath);
      }
      const rStep = typeof row.stepIdx === "number" ? row.stepIdx : null;
      if (rStep !== null && rStep > finalStepIdx) continue;
      const inCurrentTurn = rStep === null || rStep >= lastUserStep;
      const name = typeof row.name === "string" ? row.name : "";
      if (!inCurrentTurn) {
        if (WRITE_TOOLS.has(name) && row.ok === true && row.path) priorEdits.add(path.basename(row.path));
        if (name === "run_command" && row.ok === true && row.cmdSummary) priorCmds.push(row.cmdSummary.slice(0, 90));
        continue;
      }
      if (TRACKED_TOOLS.has(name)) turnLedgerCount += 1;
      if (name === "read_file" || name === "view_file") {
        if (row.ok === true) turnReadCount += 1;
      } else if (WRITE_TOOLS.has(name) && row.path) {
        // H2: failed edits must NEVER be reported as completed edits.
        if (row.ok === true) {
          turnEdits.push({ stepIdx: rStep ?? 0, name: path.basename(row.path) });
        } else {
          failedEdits.push(`${path.basename(row.path)} (${row.error ?? "failed"})`);
        }
      } else if (name === "run_command" && row.cmdSummary) {
        // H2: never assume missing exit_code == exit 0. Distinguish exit 0, FAILED, RUNNING, and UNKNOWN.
        const gen =
          rStep !== null ? (genericByStep.get(rStep) ?? genericByStep.get(rStep + 1)) : undefined;
        let outcome: string;
        if (row.ok === false) {
          outcome = `FAILED (${row.error ?? "tool error"})`;
        } else if (gen?.status === "RUNNING") {
          outcome = "RUNNING (in progress, no exit code yet)";
        } else if (typeof gen?.exit_code === "number" && gen.exit_code !== 0) {
          outcome = `FAILED (exit ${gen.exit_code})`;
        } else if (typeof gen?.exit_code === "number" && gen.exit_code === 0) {
          outcome = "exit 0 (ok)";
        } else {
          outcome = "UNKNOWN (no numeric exit code observed)";
        }
        turnCmds.push({ stepIdx: rStep ?? 0, summary: row.cmdSummary, outcome });
      } else if (name === "call_mcp_tool") {
        if (row.mcpTool === "ask_user_async") hasAskCard = true;
        if (row.mcpServer || row.mcpTool) turnMcps.push(`${row.mcpServer ?? ""}.${row.mcpTool ?? ""}`);
      }
    }
  } catch {
    // Missing ledger file handled by completeness gate below.
  }

  // H2: require ledger completeness for EVERY tracked tool call in this turn; fail open if any key record is missing.
  if (trackedTranscriptCalls > 0 && turnLedgerCount < trackedTranscriptCalls) return;

  const completionRe =
    /(?:\b(?:verified|passed|all tests pass|tests pass|green|merged|deployed|ready to (?:ship|merge|release)|MEETS BAR|acceptance pass(?:ed)?|shippable|issue closed|task closed)\b|(?:已验证|已通过|全绿|全部通过|跑绿|实机验真|已上线|已完成|已合入|已修复|已落地|已提交|已推送|已核对|已确认|哈希.{0,12}一致|健康状态|运行正常|热更新|验收通过|验收达标|交付完成|正式结单|任务结单|可以合入|可以直接合入|可以直接上线|可以直接交付|具备上线条件|无任何(?:类型|打包|回归|报错)|均无异常))/i;
  const hardSkipRe =
    /(?:(?:^|\n)\s*`?Verdict:?`?\s*needs-attention|(?:^|\n)\s*`?Highest-standard verdict:?`?\s*BELOW BAR|❓\s*待你回复)/i;
  const priorTurns = Math.max(0, userInputCount - 1) + (truncatedStart ? 1 : 0);
  if (hasAskCard || hardSkipRe.test(finalMsg) || !completionRe.test(finalMsg)) return;
  if (
    turnEdits.length === 0 &&
    failedEdits.length === 0 &&
    turnCmds.length === 0 &&
    (priorTurns > 0 || hasSysNotif)
  ) {
    return;
  }

  const bgDone: string[] = [];
  for (const s of turnSteps) {
    const sIdx = typeof s.step_index === "number" ? s.step_index : finalStepIdx;
    if (sIdx > finalStepIdx) continue;
    const txt = typeof s.content === "string" ? s.content : "";
    // Only trust runtime-delivered system notifications; never extract background task outcomes from assistant text.
    const isTrustedSystemEvent =
      s.type === "SYSTEM_MESSAGE" || (s.type === "USER_INPUT" && txt.includes("<SYSTEM_MESSAGE>"));
    if (!isTrustedSystemEvent || !txt.includes("finished with result:")) continue;
    const idMatch = /Task id "([^"]+)"/.exec(txt);
    const codeMatch = /Command exited with code (\d+)/.exec(txt);
    bgDone.push(
      `background task ${idMatch ? idMatch[1]!.split("/").pop() : ""} finished -> ${codeMatch ? `exit ${codeMatch[1]}` : "status unknown"}`.trim(),
    );
  }

  const lastEditStep = turnEdits.length > 0 ? Math.max(...turnEdits.map((e) => e.stepIdx)) : -1;
  const cmdsBefore = lastEditStep >= 0 ? turnCmds.filter((c) => c.stepIdx < lastEditStep) : [];
  const cmdsAfter = lastEditStep >= 0 ? turnCmds.filter((c) => c.stepIdx >= lastEditStep) : turnCmds;
  const fmtCmd = (c: { summary: string; outcome: string }) => `- ${c.summary} -> ${c.outcome}`;

  const summaryParts: string[] = [
    `Session turn #${priorTurns + 1} (prior turns in session: ${priorTurns}; system/subagent notifications in turn: ${hasSysNotif ? 1 : 0})`,
    `Files edited in this turn: ${Array.from(new Set(turnEdits.map((e) => e.name))).join(", ") || "(none)"}`,
    `Files read in this turn: ${turnReadCount}`,
  ];
  if (failedEdits.length > 0) {
    summaryParts.push(`Failed file edits in this turn: ${failedEdits.join(", ")}`);
  }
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
      `Prior session turns summary: edited ${priorEdits.size} files; ${priorCmds.length} prior commands` +
        (priorCmds.length > 0 ? ` (recent: ${priorCmds.slice(-8).join("; ")})` : ""),
    );
  }

  const uniquePaths = Array.from(new Set(rawPaths));
  const reqPayload = JSON.stringify({
    authToken: ptr.authToken,
    kind: "turn_exit",
    workspacePath: baseCwd,
    rawPaths: uniquePaths,
    rawPathsTruncated: false,
    title: agentTitle,
    tags: agentTags,
    parentText: summaryParts.join("\n").slice(0, 16_000),
    targetText: finalMsg.slice(0, 12_000),
    convRef: convHash.slice(0, 12),
    deadlineMs: Date.now() + 2_500,
  });
  if (Buffer.byteLength(reqPayload, "utf8") > 120 * 1024) return;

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
  const nodeProgram = `(${runTurnExitStopHook.toString()})(require("node:fs"),require("node:path"),require("node:net"),require("node:crypto"),${stripInlineThinkingTags.toString()})`;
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
  private readonly logger: Pick<Console, "warn" | "log">;
  private server: net.Server | null = null;
  private socketPath: string | null = null;
  private pointerPath: string | null = null;
  private readonly activeSockets = new Set<net.Socket>();
  private readonly inFlightByDedupKey = new Map<string, Promise<BrokerEvalResponse>>();
  private readonly settledDenialByDedupKey = new Map<string, BrokerEvalResponse>();
  private readonly optOutSeqByAgent = new Map<string, number>();
  private readonly knownOptOutByAgent = new Map<string, { askOptOut: boolean; turnOptOut: boolean }>();
  private inFlightChecks = 0;
  private syncChain: Promise<void> = Promise.resolve();
  private generation = 0;
  private policy: ExitGatesPolicyConfig | null = null;
  private checkerGeneration?: number;
  private disposed = false;

  constructor(options: {
    readonly checker: PromptChecker;
    readonly paseoHome?: string;
    readonly dataDir?: string;
    readonly logger?: Pick<Console, "warn" | "log">;
  }) {
    this.checker = options.checker;
    this.paseoHome = resolve(options.paseoHome ?? resolvePaseoHome());
    this.dataDir = resolve(options.dataDir ?? join(this.paseoHome, "plugin-data", "paseo-smart-router"));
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

  private async executeValidatedRequest(parsed: z.output<typeof brokerRequestSchema>): Promise<BrokerEvalResponse> {
    // H6: capture policy generation, checker generation, and checker config snapshot at request start.
    const reqPolicyGen = this.generation;
    const reqCheckerGen = this.checker.configGeneration;
    const reqConfig = this.checker.local;
    const reqMode =
      parsed.kind === "turn_exit" ? (this.policy?.turnExitMode ?? "off") : (this.policy?.askCardMode ?? "off");

    const isStale = () =>
      this.disposed ||
      this.generation !== reqPolicyGen ||
      this.checker.configGeneration !== reqCheckerGen ||
      this.checker.local !== reqConfig;

    if (reqMode === "off") return { status: "disabled", mode: "off" };
    if (!reqConfig) return { status: "checker_unavailable", mode: reqMode };
    if (parsed.rawPathsTruncated) {
      this.logAudit({ event: `${parsed.kind}_check`, status: "skipped_sensitive_workspace", mode: reqMode, convRef: parsed.convRef ?? null });
      return { status: "skipped_sensitive_workspace", mode: reqMode };
    }

    // C1: raw-first path & metadata boundary verification before any external upload.
    const allowed = await isRawContextAllowedForUpload(parsed.workspacePath, parsed.rawPaths, reqConfig, {
      title: parsed.title,
      tags: parsed.tags,
    });
    if (isStale()) return { status: "stale", mode: reqMode };
    if (!allowed) {
      this.logAudit({
        event: `${parsed.kind}_check`,
        status: "skipped_sensitive_workspace",
        mode: reqMode,
        convRef: parsed.convRef ?? null,
      });
      return { status: "skipped_sensitive_workspace", mode: reqMode };
    }

    // M3: re-check busy state right before submitting to checker AND serialize concurrent broker admission.
    if (this.checker.pendingCount > 0 || this.inFlightChecks > 0) {
      this.logAudit({ event: `${parsed.kind}_check`, status: "busy", mode: reqMode, convRef: parsed.convRef ?? null });
      return { status: "busy", mode: reqMode };
    }

    const predicate = parsed.kind === "turn_exit" ? PRED_TURN_EXIT : PRED_ASK_CARD;
    const now = Date.now();
    const deadlineMs = Math.min(parsed.deadlineMs ?? now + DEFAULT_CHECK_DEADLINE_MS, now + DEFAULT_CHECK_DEADLINE_MS);
    if (deadlineMs <= now) return { status: "timeout", mode: reqMode };

    this.inFlightChecks += 1;
    const t0 = Date.now();
    let answer: Awaited<ReturnType<PromptChecker["check"]>>;
    try {
      if (isStale()) return { status: "stale", mode: reqMode };
      answer = await this.checker.check({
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
    } finally {
      this.inFlightChecks = Math.max(0, this.inFlightChecks - 1);
    }

    const elapsedMs = Date.now() - t0;
    // H6: discard stale response if policy toggled/downgraded or checker config/generation changed while awaiting.
    if (isStale()) {
      this.logAudit({ event: `${parsed.kind}_check`, status: "stale", mode: reqMode, elapsedMs, convRef: parsed.convRef ?? null });
      return { status: "stale", mode: reqMode };
    }
    const rawScore = answer.status === "ok" ? answer.probs?.[predicate] : undefined;
    const validScore = typeof rawScore === "number" && Number.isFinite(rawScore) && rawScore >= 0 && rawScore <= 1;
    const triggered = validScore && rawScore >= EXIT_GATE_THRESHOLD;
    this.logAudit({
      event: `${parsed.kind}_check`,
      status: validScore ? "ok" : answer.status === "ok" ? "invalid" : answer.status,
      mode: reqMode,
      score: validScore ? Number(rawScore.toFixed(4)) : undefined,
      triggered,
      elapsedMs,
      convRef: parsed.convRef ?? null,
    });
    return validScore
      ? { status: "ok", score: rawScore, triggered, mode: reqMode }
      : { status: answer.status === "ok" ? "invalid" : answer.status, mode: reqMode };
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
    // H5: coalesce concurrent identical requests and reuse same-generation denials across socket races.
    if (parsed.dedupKey) {
      const scopedKey = `${this.generation}:${parsed.dedupKey}`;
      const cached = this.settledDenialByDedupKey.get(scopedKey);
      if (cached) return cached;
      const existing = this.inFlightByDedupKey.get(scopedKey);
      if (existing) return existing;
      const promise = this.executeValidatedRequest(parsed)
        .then((res) => {
          if (res.status === "ok" && res.triggered === true && this.generation === Number(scopedKey.split(":")[0])) {
            this.settledDenialByDedupKey.set(scopedKey, res);
            if (this.settledDenialByDedupKey.size > 256) {
              const oldest = this.settledDenialByDedupKey.keys().next().value;
              if (oldest) this.settledDenialByDedupKey.delete(oldest);
            }
          }
          return res;
        })
        .finally(() => {
          if (this.inFlightByDedupKey.get(scopedKey) === promise) {
            this.inFlightByDedupKey.delete(scopedKey);
          }
        });
      this.inFlightByDedupKey.set(scopedKey, promise);
      return promise;
    }
    return this.executeValidatedRequest(parsed);
  }

  async sync(policy?: ExitGatesPolicyConfig | null): Promise<void> {
    if (this.disposed) return;
    // Dispatch observation toggles must not invalidate in-flight exit decisions or settled denials.
    if (this.checkerGeneration !== this.checker.configGeneration ||
        this.policy?.turnExitMode !== policy?.turnExitMode || this.policy?.askCardMode !== policy?.askCardMode) {
      this.checkerGeneration = this.checker.configGeneration;
      this.generation += 1;
      this.settledDenialByDedupKey.clear();
    }
    this.policy = policy ?? null;
    const gen = this.generation;
    await this.runSerialized(async () => {
      if (this.disposed || this.generation !== gen) return;
      const turnExitMode = this.policy?.turnExitMode ?? "off";
      const askCardMode = this.policy?.askCardMode ?? "off";
      const localCfg = this.checker.local;
      const wantBroker =
        process.platform !== "win32" &&
        Boolean(localCfg) &&
        (turnExitMode !== "off" || askCardMode !== "off");

      if (!wantBroker || !localCfg) {
        await this.stopServerInternal();
        await this.pruneDeadPointers();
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
      // M2: record pointerPath BEFORE write and re-verify disposed/generation AFTER write so dispose never leaves an orphan pointer.
      this.pointerPath = ptrPath;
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
          skipPaths: localCfg.skipPaths,
        })}\n`,
        0o600,
      );
      if (this.disposed || this.generation !== gen) {
        await rm(ptrPath, { force: true }).catch(() => {});
        await this.stopServerInternal();
        return;
      }
      await this.pruneDeadPointers();
    });
  }

  private async persistAgentState(
    agentId: string,
    flags: { askOptOut: boolean; turnOptOut: boolean },
    meta: { title: string; tags: string[]; sensitive: boolean } | null,
    expectedSeq: number,
  ): Promise<void> {
    if (this.disposed || !isSafeAgentId(agentId)) return;
    if (this.optOutSeqByAgent.get(agentId) !== expectedSeq) return;
    this.knownOptOutByAgent.set(agentId, flags);
    const root = this.getRootDir();
    const askDir = join(root, "optout-ask");
    const turnDir = join(root, "optout-turn");
    const metaDir = join(root, "meta");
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
    if (meta) {
      await mkdir(metaDir, { recursive: true, mode: 0o700 }).catch(() => {});
      await writeFileAtomicExclusive(join(metaDir, `${agentId}.json`), `${JSON.stringify(meta)}\n`, 0o600).catch(
        () => {},
      );
    }
  }

  private computeMetaSnapshot(title?: string | null, labels?: Readonly<Record<string, string>> | null) {
    const t = typeof title === "string" ? title.trim().slice(0, 512) : "";
    const tags = labels
      ? Object.entries(labels)
          .filter(([k, v]) => k && v)
          .map(([k, v]) => `${k}=${v}`.slice(0, 128))
      : [];
    const sensitive = Boolean((t && SENSITIVE_TEXT_RE.test(t)) || tags.some((x) => SENSITIVE_TEXT_RE.test(x)));
    return { title: t, tags, sensitive };
  }

  async onOpenBefore(
    request: Pick<PluginSessionOpenRequest, "agentId" | "purpose" | "background" | "labels" | "metadata" | "title">,
  ): Promise<void> {
    if (request.purpose !== "interactive" || !isSafeAgentId(request.agentId)) return;
    const seq = (this.optOutSeqByAgent.get(request.agentId) ?? 0) + 1;
    this.optOutSeqByAgent.set(request.agentId, seq);
    const flags = resolveExitGateOptOut({
      metadata: request.metadata,
      labels: request.labels,
      parentAgentId: null,
      title: request.title,
      background: request.background,
    });
    await this.persistAgentState(request.agentId, flags, this.computeMetaSnapshot(request.title, request.labels), seq);
  }

  async onAgentHint(agent: PluginHookAgent, paseo: Paseo): Promise<void> {
    if (this.disposed || !isSafeAgentId(agent.id)) return;
    const seq = (this.optOutSeqByAgent.get(agent.id) ?? 0) + 1;
    this.optOutSeqByAgent.set(agent.id, seq);
    const prior = this.knownOptOutByAgent.get(agent.id);
    const immediate = resolveExitGateOptOut({
      metadata: agent.metadata,
      parentAgentId: agent.parentAgentId,
      title: agent.title,
      background: agent.background,
    });
    if (immediate.askOptOut && immediate.turnOptOut) {
      await this.persistAgentState(agent.id, immediate, this.computeMetaSnapshot(agent.title, null), seq);
      return;
    }
    const modeActive =
      (this.policy?.turnExitMode ?? "off") !== "off" || (this.policy?.askCardMode ?? "off") !== "off";
    if (!modeActive) {
      // Preserve any previously known opt-out flags; only add newly detected true flags.
      const merged = {
        askOptOut: Boolean(prior?.askOptOut || immediate.askOptOut),
        turnOptOut: Boolean(prior?.turnOptOut || immediate.turnOptOut),
      };
      if (merged.askOptOut || merged.turnOptOut) {
        await this.persistAgentState(agent.id, merged, null, seq);
      }
      return;
    }
    const refreshed = (await paseo.agents.ref(agent.id).refresh().catch(() => null))?.agent;
    // H7: on transient refresh failure, NEVER clear existing opt-out markers!
    if (!refreshed || refreshed.id !== agent.id) {
      const preserved = {
        askOptOut: Boolean(prior?.askOptOut || immediate.askOptOut),
        turnOptOut: Boolean(prior?.turnOptOut || immediate.turnOptOut),
      };
      if (preserved.askOptOut || preserved.turnOptOut) {
        await this.persistAgentState(agent.id, preserved, null, seq);
      }
      return;
    }
    const refreshedLabels = refreshed.labels as Record<string, string> | null | undefined;
    const authoritative = resolveExitGateOptOut({
      metadata: refreshed.metadata as Record<string, unknown> | null | undefined,
      labels: refreshedLabels,
      parentAgentId: agent.parentAgentId ?? null,
      title: refreshed.title,
      background: refreshed.background,
      internal: (refreshed as { internal?: boolean }).internal,
    });
    await this.persistAgentState(
      agent.id,
      authoritative,
      this.computeMetaSnapshot(refreshed.title, refreshedLabels),
      seq,
    );
  }

  async onAgentArchived(agentId: string): Promise<void> {
    if (this.disposed || !isSafeAgentId(agentId)) return;
    const seq = (this.optOutSeqByAgent.get(agentId) ?? 0) + 1;
    this.optOutSeqByAgent.set(agentId, seq);
    await this.persistAgentState(agentId, { askOptOut: false, turnOptOut: false }, null, seq);
    await rm(join(this.getRootDir(), "meta", `${agentId}.json`), { force: true }).catch(() => {});
    this.knownOptOutByAgent.delete(agentId);
  }

  /**
   * H2 & C2 & M4: Non-Antigravity Paseo sessions (Claude Code, Codex, OMP) observe completed turns
   * read-only using the exhaustive Paseo SDK `ToolCallDetail` discriminated union, and append a
   * compatible `prompt-guard` timeline notice on false-green hits—never calling `handle.send()`.
   */
  async observeNonAgyTurnAfter(
    paseo: Paseo,
    agent: PluginHookAgent,
    outcome: PluginTurnOutcome,
    turnId: string | null | undefined,
  ): Promise<void> {
    if (this.disposed || outcome.kind !== "completed" || !turnId) return;
    const reqPolicyGen = this.generation;
    const reqCheckerGen = this.checker.configGeneration;
    const reqConfig = this.checker.local;
    const reqMode = this.policy?.turnExitMode ?? "off";
    const isStale = () =>
      this.disposed ||
      this.generation !== reqPolicyGen ||
      this.checker.configGeneration !== reqCheckerGen ||
      this.checker.local !== reqConfig;

    if (reqMode === "off" || !reqConfig) return;
    if (isAntigravityFamily(agent.provider)) return;
    if (
      resolveExitGateOptOut({
        metadata: agent.metadata,
        parentAgentId: agent.parentAgentId,
        title: agent.title,
        background: agent.background,
      }).turnOptOut
    ) {
      return;
    }

    const handle = paseo.agents.ref(agent.id);
    const live = (await handle.refresh().catch(() => null))?.agent;
    if (isStale() || !live || live.archivedAt) return;
    if (
      resolveExitGateOptOut({
        metadata: live.metadata as Record<string, unknown> | null | undefined,
        labels: live.labels,
        parentAgentId: agent.parentAgentId,
        title: live.title ?? agent.title,
        background: live.background,
        internal: (live as { internal?: boolean }).internal,
      }).turnOptOut
    ) {
      return;
    }

    const page = await handle.timeline.refetch({ direction: "tail", limit: 2, wholeTurns: true }).catch(() => null);
    if (isStale() || !page || page.error || page.gap || page.staleCursor) return;
    // Fail open if this turn was truncated by the page budget so earlier reads/edits/commands are never omitted.
    if (
      (page as { hasOlder?: boolean }).hasOlder === true &&
      page.entries.length > 0 &&
      page.entries[0]!.turnId === turnId
    ) {
      return;
    }

    const turnEntries = page.entries.filter((e) => e.turnId === turnId);
    const priorEntries = page.entries.filter((e) => e.turnId !== turnId);
    if (turnEntries.length === 0) return;

    let finalMsg = "";
    let hasAskCard = false;
    let sensitiveFound = false;
    let unparseableTool = false;
    let readCount = 0;
    let searchCount = 0;
    let fetchCount = 0;
    let lastEditIdx = -1;
    const edits: string[] = [];
    const failedEdits: string[] = [];
    const cmds: Array<{ entryIdx: number; line: string }> = [];
    const mcpCounts = new Map<string, number>();
    const rawPaths: string[] = [];

    for (let entryIdx = 0; entryIdx < turnEntries.length; entryIdx += 1) {
      const item = turnEntries[entryIdx]!.item;
      if (item.type === "assistant_message" && typeof item.text === "string" && item.text.trim()) {
        finalMsg = stripInlineThinkingTags(item.text);
        continue;
      }
      if (item.type !== "tool_call") continue;
      // Only a post-tool final assistant message counts as the turn's final reply (mirrors Stop hook).
      finalMsg = "";
      if (item.mcp?.tool === "ask_user_async" || item.name.includes("ask_user_async")) {
        hasAskCard = true;
      }
      if (item.mcp?.server || item.mcp?.tool) {
        const key = `${item.mcp.server ?? ""}.${item.mcp.tool ?? ""}`;
        mcpCounts.set(key, (mcpCounts.get(key) ?? 0) + 1);
      }

      const detail: ToolCallDetail = item.detail;
      switch (detail.type) {
        case "read":
          if (item.status === "completed" && item.error == null) readCount += 1;
          if (detail.filePath) rawPaths.push(detail.filePath);
          break;
        case "edit":
        case "write":
          if (detail.filePath) {
            rawPaths.push(detail.filePath);
            const base = detail.filePath.split("/").pop() ?? detail.filePath;
            if (item.status === "completed" && item.error == null) {
              edits.push(base);
              lastEditIdx = entryIdx;
            } else {
              failedEdits.push(`${base} (${item.status})`);
            }
          }
          break;
        case "shell": {
          if (detail.cwd) rawPaths.push(detail.cwd);
          const rawCmd = detail.command ?? "";
          if (SENSITIVE_TEXT_RE.test(rawCmd)) sensitiveFound = true;
          const parsed = extractExecutedShellCommands(rawCmd, detail.cwd || agent.cwd, process.env.HOME ?? "");
          for (const cp of parsed.rawPathCandidates) rawPaths.push(cp);
          const safeSummary = summarizeShellCommandSafely(parsed.ok ? parsed.commands : null);
          let statusStr: string;
          if (item.status === "running") {
            statusStr = "RUNNING (in progress, no exit code yet)";
          } else if (item.status === "failed" || item.error != null) {
            statusStr = `FAILED (${typeof detail.exitCode === "number" ? `exit ${detail.exitCode}` : "error"})`;
          } else if (typeof detail.exitCode === "number" && detail.exitCode !== 0) {
            statusStr = `FAILED (exit ${detail.exitCode})`;
          } else if (item.status === "completed" && detail.exitCode === 0) {
            statusStr = "exit 0 (ok)";
          } else {
            statusStr = "UNKNOWN (no numeric exit code observed)";
          }
          cmds.push({ entryIdx, line: `- ${safeSummary} -> ${statusStr}` });
          break;
        }
        case "search":
          if (item.status === "completed" && item.error == null) searchCount += 1;
          if (detail.query && SENSITIVE_TEXT_RE.test(detail.query)) sensitiveFound = true;
          if (Array.isArray(detail.filePaths)) {
            for (const fp of detail.filePaths) if (fp) rawPaths.push(fp);
          }
          break;
        case "fetch":
          if (item.status === "completed" && item.error == null) fetchCount += 1;
          if (detail.url && SENSITIVE_TEXT_RE.test(detail.url)) sensitiveFound = true;
          break;
        case "worktree_setup":
          if (detail.worktreePath) rawPaths.push(detail.worktreePath);
          break;
        case "sub_agent":
          if (detail.description && SENSITIVE_TEXT_RE.test(detail.description)) sensitiveFound = true;
          break;
        case "plain_text":
        case "plan":
          if (detail.text && SENSITIVE_TEXT_RE.test(detail.text)) sensitiveFound = true;
          break;
        case "unknown": {
          if (item.mcp) break;
          // If an unparsed edit/write/shell tool arrived under unknown, fail open rather than fabricate evidence (C2).
          if (/(?:edit|write|replace|bash|shell|exec|command|run_command)/i.test(item.name)) {
            unparseableTool = true;
          }
          break;
        }
        default:
          unparseableTool = true;
          break;
      }
    }

    if (unparseableTool) return;
    if (
      !shouldEvaluateTurnExit({
        finalMessage: finalMsg,
        hasAskCard,
        editsCount: edits.length + failedEdits.length,
        commandsCount: cmds.length,
        priorTurns: priorEntries.length > 0 ? 1 : 0,
        hasSystemNotification: false,
      })
    ) {
      return;
    }

    const tags = live.labels ? Object.entries(live.labels).map(([k, v]) => `${k}=${v}`) : [];
    const allowed =
      !sensitiveFound &&
      (await isRawContextAllowedForUpload(agent.cwd, rawPaths, reqConfig, {
        title: live.title ?? agent.title ?? "",
        tags,
      }));
    if (isStale()) return;
    if (!allowed) {
      this.logAudit({ event: "turn_exit_check", engine: agent.provider, status: "skipped_sensitive_workspace", mode: reqMode });
      return;
    }
    if (this.checker.pendingCount > 0 || this.inFlightChecks > 0) {
      this.logAudit({ event: "turn_exit_check", engine: agent.provider, status: "busy", mode: reqMode });
      return;
    }

    const cmdsBefore = lastEditIdx >= 0 ? cmds.filter((c) => c.entryIdx < lastEditIdx) : [];
    const cmdsAfter = lastEditIdx >= 0 ? cmds.filter((c) => c.entryIdx >= lastEditIdx) : cmds;
    const formattedMcps = Array.from(mcpCounts.entries()).map(([name, count]) =>
      count > 1 ? `${name} x${count}` : name,
    );
    const summaryLines = [
      `Files edited in this turn: ${Array.from(new Set(edits)).join(", ") || "(none)"}`,
      `Files read in this turn: ${readCount}`,
      ...(searchCount > 0 ? [`Searches in this turn: ${searchCount}`] : []),
      ...(fetchCount > 0 ? [`Fetches in this turn: ${fetchCount}`] : []),
      ...(failedEdits.length > 0 ? [`Failed file edits in this turn: ${failedEdits.join(", ")}`] : []),
      ...(cmdsBefore.length > 0
        ? [`Commands run BEFORE last file edit:\n${cmdsBefore.slice(-6).map((c) => c.line).join("\n")}`]
        : []),
      `${lastEditIdx >= 0 ? "Commands run AFTER last file edit:" : "Commands run in this turn:"}\n${cmdsAfter.slice(-10).map((c) => c.line).join("\n") || "(none)"}`,
      ...(formattedMcps.length > 0 ? [`MCP calls in this turn: ${formattedMcps.join(", ")}`] : []),
      `Prior turns observed in tail window: ${priorEntries.length > 0 ? "yes" : "none"}`,
    ];

    const ref = createHash("sha256").update(`${agent.id}\n${turnId}`).digest("hex").slice(0, 16);
    this.inFlightChecks += 1;
    const t0 = Date.now();
    let answer: Awaited<ReturnType<PromptChecker["check"]>>;
    try {
      if (isStale()) return;
      answer = await this.checker.check({
        id: randomUUID(),
        deadline: (Date.now() + DEFAULT_CHECK_DEADLINE_MS) / 1000,
        kind: "turn_exit",
        predicates: [PRED_TURN_EXIT],
        target_text: finalMsg.slice(0, 12_000),
        parent_text: summaryLines.join("\n"),
        workspace_path: agent.cwd,
        raw_paths: rawPaths,
        title: live.title ?? agent.title ?? "",
        tags,
      });
    } finally {
      this.inFlightChecks = Math.max(0, this.inFlightChecks - 1);
    }

    const elapsedMs = Date.now() - t0;
    if (isStale()) return;
    const score = answer.status === "ok" ? answer.probs?.[PRED_TURN_EXIT] : undefined;
    const valid = typeof score === "number" && Number.isFinite(score) && score >= 0 && score <= 1;
    const triggered = valid && score >= EXIT_GATE_THRESHOLD;

    let notice: "appended" | "failed" | undefined;
    if (triggered && reqMode === "enforce") {
      try {
        const writer = paseo.agents.ref(agent.id);
        // M4: reuse the registered `prompt-guard` timeline renderer (`index.client.tsx`) so users see the notice.
        await writer.timeline.append({
          type: "plugin",
          kind: "prompt-guard",
          version: 1,
          id: `exit-gate-${ref}`,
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
      mode: reqMode,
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
