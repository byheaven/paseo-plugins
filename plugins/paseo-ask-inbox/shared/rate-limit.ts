// Shared by paseo-ask-inbox and paseo-smart-router: edit common/shared/rate-limit.ts,
// then run `node scripts/sync-common.mjs`.

export type FailureKind = "error" | "rate_limit";

export type ExhaustedWindowKind = "session" | "weekly" | "monthly" | "unknown";

export interface DetectedLimitStop {
  message: string;
  resetAtMs: number | null;
  structured: boolean;
  transient: boolean;
  windowKind?: ExhaustedWindowKind;
}

export interface FailureSummaryLike {
  readonly disposition?: string | null;
  readonly category?: string | null;
}

const RATE_LIMIT_MAX_HORIZON_MS = 7 * 24 * 3_600_000 + 3_600_000;
const MAX_ASSISTANT_NOTICE_CHARS = 500;
const MAX_ERROR_NOTICE_CHARS = 1200;

const STRUCTURED_LIMIT_CODES = new Set([
  "rate_limit",
  "rate_limit_exceeded",
  "rate_limit_error",
  "usage_limit_reached",
  "usage_limit_exceeded",
  "resource_exhausted",
]);

const CYBER_POLICY_EXACT_CODE = /^cyber[_-]?policy$/i;

const CYBER_POLICY_TEXT_PATTERNS = [
  /flagged\s+for\s+possible\s+cybersecurity\s+risk/i,
  /apply\s+for\s+daybreak\s+access/i,
  /more\s+cyber\s+permissive\s+safeguards/i,
  /platform\.openai\.com\/settings\/organization\/status-and-access/i,
  /\bcode\s*[:=]\s*["']?cyber[_-]?policy["']?\b/i,
  /"code"\s*:\s*"cyber[_-]?policy"/i,
  /\bcyber(?:Policy|_policy)\b/i,
];

const NON_LIMIT_CODES =
  /insufficient_quota|credit_balance_exhausted|billing_error|payment_required|context_length_exceeded|invalid_api_key|authentication_error|permission_error|invalid_request_error|not_found_error|model_not_found|enospc|edquot|disk_full/i;

const HARD_FAULT_PATTERNS = [
  /\b(?:ENOSPC|EDQUOT)\b/i,
  /\bdisk\s+quota\b|no space left on device|disk full/i,
  /宿主机磁盘空间不足|磁盘空间不足/i,
  /未落盘高风险操作|高风险操作/i,
  /antigravity cli closed output or exited/i,
  /\bprocess exited with (?:code|status)\b/i,
  /\b(?:command|subprocess|child process|cli process|app-server|worker|script|task)\b[^\n]{0,40}\b(?:failed|exited|terminated)\b[^\n]{0,30}\b(?:exit\s+(?:status|code)|status|code)\s*\d+\b/i,
  /\bexit(?:ed)?\s+(?:with\s+)?(?:status|code)\s*\d+\b/i,
  /\bterminated\s*(?:\(code\s*\d+\)|with\s+(?:exit\s+)?(?:code|status)\s*\d+|by\s+signal)\b/i,
  /\bexited unexpectedly\b|\bunexpectedly exited\b/i,
  /\bcli process exited\b|\bapp-server exited\b|\bchild process exited\b/i,
];

const RESOURCE_LIMIT_PATTERN =
  /\b(?:memory|ram|heap|stack|cpu|disk|storage|file(?:[\s_-]?size)?|upload|download|payload(?:[\s_-]?size)?|body(?:[\s_-]?size)?|request[\s_-]?size|response[\s_-]?size|output[\s_-]?size|recursion|call[\s_-]?stack|depth|nesting|timeout|execution[\s_-]?time|wall[\s_-]?time|retry|connection|socket|buffer|line|path|argument|open\s+files?|descriptor|inode|thread|process)\s+(?:usage\s+)?limit\b/i;

const NON_LIMIT_PATTERNS = [
  ...CYBER_POLICY_TEXT_PATTERNS,
  ...HARD_FAULT_PATTERNS,
  RESOURCE_LIMIT_PATTERN,
  /context[ _-](?:length|window|size)/i,
  /(?:prompt|input) is too long/i,
  /maximum context/i,
  /too many (?:input )?tokens/i,
  /insufficient[_ ]quota/i,
  /credit[_ ]balance/i,
  /payment[_ ]required/i,
  /\bbilling\b/i,
  /prepaid|prepay|insufficient (?:funds|credits)|no credits remaining|out of ai credits/i,
  /invalid[_ ]api[_ ]key|unauthorized|authentication failed|not authenticated|login required|requires sign-in/i,
];

const RENEWABLE_LIMIT_PATTERNS = [
  /you(?:'|’)?ve (?:hit|reached) your (?:(?:5[- ]?hour|five[- ]?hour|weekly|daily|monthly|session)\s+)?(?:usage\s+)?limit/i,
  /you have (?:hit|reached) your (?:(?:5[- ]?hour|five[- ]?hour|weekly|daily|monthly|session)\s+)?(?:usage\s+)?limit/i,
  /you have exhausted your capacity/i,
  /(?:usage|session|5[- ]?hour|five[- ]?hour|weekly|daily|monthly|rate)[ _-]limit\b[^\n]{0,32}\b(?:reached|exceeded|hit)/i,
  /\b(?:hit|reached|exceeded)\b[^\n]{0,36}\b(?:usage|session|5[- ]?hour|five[- ]?hour|weekly|daily|monthly|rate)[ _-]limit\b/i,
  /usage_limit_(?:reached|exceeded)/i,
  /rate_limit_(?:exceeded|error)/i,
  /\brate[- ]limited\b/i,
  /(?:usage|session|5[- ]?hour|five[- ]?hour|weekly|daily|monthly|model)?\s*quota (?:has been )?(?:reached|exceeded|exhausted)/i,
  /quota will reset/i,
  /monthly google ai ultra allowance|allowance in third-party apps/i,
  /resource[_ ]exhausted|resource has been exhausted/i,
  /too many requests/i,
  /\b(?:http(?:\/[12](?:\.\d)?)?|status(?:\s+code)?|api\s+error:?|(?<!exit\s)error:?)\s*429\b|\b(?:resource_exhausted|too_many_requests|rate_limit(?:_exceeded)?|http|api|rpc|grpc|status)\s*\(code\s+429\)|\b429\s+too\s+many\s+requests\b/i,
];

const ASSISTANT_DIAGNOSTIC_PREFIX =
  /^(?:(?:⚠\ufe0f?\s*|\[(?:system\s+)?error\]\s*|(?:api\s+|provider\s+)?(?:error|warning)\s*[:\-]\s*|(?:claude|codex|gemini|openai|anthropic|google|antigravity|omp)\s*[:\-]\s*)*)/i;

const ASSISTANT_CONVERSATIONAL_PROSE_PATTERN =
  /\b(?:i\s+(?:have\s+)?(?:fixed|resolved|updated|added|implemented|handled|tested|checked|verified)|fixed\s+handling|all\s+tests\s+pass|tests\s+(?:pass|passed|passing)|already\s+recovered|has\s+been\s+(?:fixed|resolved|recovered))\b/i;

const ASSISTANT_EXPLANATORY_INTRO_PATTERN =
  /^(?:if|when|unless|note|tip|example|for\s+example|the\s+error|this\s+(?:error|issue|bug|fix|change|pr|commit)|here(?:'s|\s+is))\b/i;

const ASSISTANT_LIMIT_START_PATTERNS = [
  /^you(?:'|’)?ve\s+(?:hit|reached)\s+your\b/i,
  /^you\s+have\s+(?:hit|reached)\s+your\b/i,
  /^you\s+have\s+exhausted\s+your\s+capacity\b/i,
  /^(?:your\s+)?(?:usage|session|5[- ]?hour|five[- ]?hour|weekly|daily|monthly|model|rate)[ _-](?:limit|quota)\b/i,
  /^(?:your\s+)?quota\b/i,
  /^usage_limit_(?:reached|exceeded)\b/i,
  /^rate_limit_(?:exceeded|error)\b/i,
  /^rate[- ]limited\b/i,
  /^too\s+many\s+requests\b/i,
  /^resource[_ ]exhausted\b|^resource\s+has\s+been\s+exhausted\b/i,
  /^(?:you(?:'|’)?ve|you\s+have)\s+(?:hit|reached|exceeded|exhausted|used\s+up)\s+your\s+(?:monthly\s+google\s+ai\s+ultra\s+allowance|(?:(?:monthly|daily|weekly)\s+)?allowance\s+in\s+third-party\s+apps)\b/i,
  /^(?:your\s+)?(?:monthly\s+google\s+ai\s+ultra\s+allowance|(?:(?:monthly|daily|weekly)\s+)?allowance\s+in\s+third-party\s+apps)\b[^\n]{0,40}\b(?:reached|exceeded|exhausted|hit|used\s+up|depleted|out)\b/i,
  /^(?:http(?:\/[12](?:\.\d)?)?\s*429|status(?:\s+code)?\s*429|429\s+too\s+many\s+requests)\b/i,
];

const SUBSCRIPTION_LIMIT_PATTERNS = [
  /you(?:'|’)?ve (?:hit|reached) your/i,
  /you have (?:hit|reached) your/i,
  /you have exhausted your capacity/i,
  /(?:usage|session|5[- ]?hour|five[- ]?hour|weekly|daily|monthly)[ _-]limit/i,
  /usage_limit_(?:reached|exceeded)/i,
  /quota (?:has been )?(?:reached|exceeded|exhausted)/i,
  /quota will reset/i,
  /monthly google ai ultra allowance|allowance in third-party apps/i,
  /resource[_ ]exhausted|resource has been exhausted/i,
];

// Recognizes Chinese quota-escalation wrappers written by smart-router (including older builds
// during mixed-version upgrades) without matching real crash/disk/high-risk messages.
const WRAPPED_QUOTA_ESCALATION_PATTERNS = [
  /自动续跑已达\s*\d+\s*次上限，仍触发配额限制/,
  /处理限额切换，但超时未恢复/,
  /无法核验\s+\S+\s+实时配额余量，已停止自动续跑/,
  /(?:配额等待超过|本次重置超出\s*5\s*小时窗口)[^\n]{0,40}交回\s*Bot\s*处理失败/,
  /检测到\s*(?:Free\s*计划或受保护\s*credits\s*|Free\s*或试用计划)账户，跳过自动(?:续跑|恢复)/,
  /^\*\*额度受限\*\*(?:\r?\n|$)/,
];

const QUOTED_PROSE_PATTERN = /```|~~~|^\s*>|^\s{4,}\S|`/m;

const HARD_FAULT_DISPOSITIONS = new Set([
  "side_effect_blocked",
  "low_disk",
  "exhausted",
]);

const HARD_FAULT_CATEGORIES = new Set([
  "process_exit",
  "transport_disconnect",
  "upstream_transient",
  "empty_turn",
  "low_disk",
  "side_effect_blocked",
]);

function isVetoedCode(code: string): boolean {
  return Boolean(code) && (CYBER_POLICY_EXACT_CODE.test(code) || NON_LIMIT_CODES.test(code));
}

function isVetoedText(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  return NON_LIMIT_PATTERNS.some((pattern) => pattern.test(trimmed));
}

export function isVetoedRateLimitFailure(input: {
  readonly code?: string | null;
  readonly message?: string | null;
  readonly errorMessages?: readonly string[];
}): boolean {
  const code = (input.code ?? "").trim();
  if (isVetoedCode(code)) return true;
  const message = (input.message ?? "").trim();
  if (message && isVetoedText(message)) return true;
  return Boolean(input.errorMessages?.some((errText) => isVetoedText(errText)));
}

function isDiagnosticAssistantLimitNotice(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (
    ASSISTANT_CONVERSATIONAL_PROSE_PATTERN.test(trimmed) ||
    ASSISTANT_EXPLANATORY_INTRO_PATTERN.test(trimmed)
  ) {
    return false;
  }
  const normalized = trimmed.replace(ASSISTANT_DIAGNOSTIC_PREFIX, "").trim();
  if (!normalized) return false;
  return ASSISTANT_LIMIT_START_PATTERNS.some((pattern) => pattern.test(normalized));
}

const DURATION_INTRO_RE = /(?:reset(?:s)?|try again|retry|available)\s+(?:in|after)\s+/gi;
const DURATION_UNIT_RE =
  /^(\d+)\s*(d(?:ays?)?|h(?:ours?|rs?)?|m(?:in(?:ute)?s?)?|s(?:ec(?:ond)?s?)?)(?![A-Za-z])/i;
const DURATION_SEP_RE = /^(?:\s*,\s*(?:and\s+)?|\s+and\s+|\s*)/i;

function readZonedWallClock(
  ms: number,
  fmt: Intl.DateTimeFormat,
): { year: number; month: number; day: number; hour: number; minute: number; second: number } {
  const parts = Object.fromEntries(fmt.formatToParts(new Date(ms)).map((p) => [p.type, p.value]));
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour === "24" ? "0" : parts.hour),
    minute: Number(parts.minute),
    second: Number(parts.second),
  };
}

function zonedOffsetMs(ms: number, fmt: Intl.DateTimeFormat): number {
  const wholeSecMs = Math.floor(ms / 1000) * 1000;
  const p = readZonedWallClock(wholeSecMs, fmt);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - wholeSecMs;
}

function resolveNextWallClockMs(
  nowMs: number,
  targetHour: number,
  targetMinute: number,
  timeZone?: string,
): number | null {
  try {
    const fmt = new Intl.DateTimeFormat("en-US", {
      timeZone: timeZone || undefined,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    });
    const cur = readZonedWallClock(nowMs, fmt);

    for (let dayOffset = 0; dayOffset <= 2; dayOffset += 1) {
      const targetLocalUtc = Date.UTC(
        cur.year,
        cur.month - 1,
        cur.day + dayOffset,
        targetHour,
        targetMinute,
        0,
      );
      const targetDate = new Date(targetLocalUtc);
      const y = targetDate.getUTCFullYear();
      const m = targetDate.getUTCMonth() + 1;
      const d = targetDate.getUTCDate();

      // Iteratively converge the UTC instant and probe ±2h offsets to handle DST spring-forward
      // and ambiguous fall-back repeated wall-clock times accurately.
      const g1 = targetLocalUtc - zonedOffsetMs(targetLocalUtc, fmt);
      const g2 = targetLocalUtc - zonedOffsetMs(g1, fmt);
      const g3 = targetLocalUtc - zonedOffsetMs(g2, fmt);
      const probePoints = [g3, g2, g1, g3 - 7_200_000, g3 + 7_200_000];
      const exactMatches = new Set<number>();
      for (const probe of probePoints) {
        const cand = targetLocalUtc - zonedOffsetMs(probe, fmt);
        const check = readZonedWallClock(cand, fmt);
        if (
          check.year === y &&
          check.month === m &&
          check.day === d &&
          check.hour === targetHour &&
          check.minute === targetMinute &&
          check.second === 0
        ) {
          exactMatches.add(cand);
        }
      }

      const futureExact = [...exactMatches].filter((ms) => ms > nowMs).sort((a, b) => a - b);
      if (futureExact.length > 0) {
        return futureExact[0]!;
      }

      // Non-existent spring-forward gap time resolves to the post-transition instant.
      if (exactMatches.size === 0) {
        const postGap = Math.max(g1, g2, g3);
        if (postGap > nowMs) return postGap;
      }
    }
    return null;
  } catch {
    return null;
  }
}

function parseCompoundDurationMs(text: string): number | null {
  const rankAndFactor = (rawUnit: string): { rank: number; factorMs: number } => {
    const ch = rawUnit[0]!.toLowerCase();
    if (ch === "d") return { rank: 3, factorMs: 86_400_000 };
    if (ch === "h") return { rank: 2, factorMs: 3_600_000 };
    if (ch === "m") return { rank: 1, factorMs: 60_000 };
    return { rank: 0, factorMs: 1_000 };
  };

  DURATION_INTRO_RE.lastIndex = 0;
  let intro: RegExpExecArray | null;
  while ((intro = DURATION_INTRO_RE.exec(text)) !== null) {
    let pos = intro.index + intro[0].length;
    const first = DURATION_UNIT_RE.exec(text.slice(pos));
    if (!first) continue;

    let { rank: lastRank, factorMs } = rankAndFactor(first[2]!);
    let totalMs = Number(first[1]) * factorMs;
    pos += first[0].length;

    while (pos < text.length) {
      const rest = text.slice(pos);
      const sepMatch = DURATION_SEP_RE.exec(rest);
      if (!sepMatch) break;
      const afterSep = rest.slice(sepMatch[0].length);
      const next = DURATION_UNIT_RE.exec(afterSep);
      if (!next) break;
      const nextUnit = rankAndFactor(next[2]!);
      if (nextUnit.rank >= lastRank) break;
      totalMs += Number(next[1]) * nextUnit.factorMs;
      lastRank = nextUnit.rank;
      pos += sepMatch[0].length + next[0].length;
    }

    if (totalMs > 0) return totalMs;
  }
  return null;
}

export function parseResetInstant(text: string, nowMs: number): number | null {
  const clamp = (ms: number): number | null => {
    if (!Number.isFinite(ms)) return null;
    if (ms <= nowMs || ms > nowMs + RATE_LIMIT_MAX_HORIZON_MS) return null;
    return ms;
  };

  const isoMatch = text.match(
    /(?:reset(?:s)?|try again|retry|available|until|after|limit)[^\n]{0,40}?\b(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2}))\b/i,
  );
  if (isoMatch) {
    const parsed = clamp(Date.parse(isoMatch[1]!));
    if (parsed !== null) return parsed;
  }

  const epochMatch = text.match(/\|(\d{10,13})\b/);
  if (epochMatch) {
    const num = Number(epochMatch[1]);
    const parsed = clamp(num < 1e12 ? num * 1000 : num);
    if (parsed !== null) return parsed;
  }

  const compoundDeltaMs = parseCompoundDurationMs(text);
  if (compoundDeltaMs !== null) {
    const parsed = clamp(nowMs + compoundDeltaMs);
    if (parsed !== null) return parsed;
  }

  const decimalRelMatch = text.match(
    /(?:reset(?:s)?|try again|retry|available)\s+(?:in|after)\s+(\d+(?:\.\d+)?)\s*(s|sec(?:ond)?s?|m|min(?:ute)?s?|h|hr|hours?)\b/i,
  );
  if (decimalRelMatch) {
    const amount = Number(decimalRelMatch[1]);
    const unit = decimalRelMatch[2]!.toLowerCase();
    const factor = unit.startsWith("h") ? 3_600_000 : unit.startsWith("m") ? 60_000 : 1000;
    const parsed = clamp(nowMs + Math.round(amount * factor));
    if (parsed !== null) return parsed;
  }

  const wallMatch = text.match(
    /resets?\s+(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)\s*(?:\(([^)]+)\))?/i,
  );
  if (wallMatch) {
    let hour = Number(wallMatch[1]);
    const minute = Number(wallMatch[2] ?? 0);
    const meridiem = wallMatch[3]!.toLowerCase();
    if (hour >= 1 && hour <= 12 && minute >= 0 && minute < 60) {
      if (meridiem === "am" && hour === 12) hour = 0;
      if (meridiem === "pm" && hour !== 12) hour += 12;
      const tz = wallMatch[4]?.trim();
      const candidate = resolveNextWallClockMs(nowMs, hour, minute, tz);
      if (candidate !== null) return clamp(candidate);
    }
  }

  return null;
}

export function inferWindowKindFromText(text: string): ExhaustedWindowKind {
  if (/\bmonthly\b|\b30[- ]?day\b|月度|月限额/i.test(text)) return "monthly";
  if (/\bweekly\b|\b7[- ]?day\b|seven[- _]?day|周额度|周限额/i.test(text)) return "weekly";
  if (/\b5[- ]?h(?:ours?)?\b|five[- _]?hours?|5\s*小时|session\s+(?:usage\s+)?limit/i.test(text)) {
    return "session";
  }
  return "unknown";
}

function matchesLimitText(text: string, maxChars: number, rejectQuoted: boolean): boolean {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > maxChars) return false;
  if (rejectQuoted && QUOTED_PROSE_PATTERN.test(trimmed)) return false;
  if (isVetoedText(trimmed)) return false;
  return RENEWABLE_LIMIT_PATTERNS.some((pattern) => pattern.test(trimmed));
}

export function detectRateLimitStop(input: {
  outcome:
    | { kind: "completed" }
    | { kind: "failed"; error?: { message?: string; code?: string } | null }
    | { kind: "canceled"; reason?: string };
  errorMessages: readonly string[];
  closingAssistantText: string;
  nowMs: number;
}): DetectedLimitStop | null {
  if (input.outcome.kind === "canceled") return null;

  const code = input.outcome.kind === "failed" ? (input.outcome.error?.code ?? "").trim() : "";
  const primaryMessage =
    input.outcome.kind === "failed" ? (input.outcome.error?.message ?? "").trim() : "";

  // Real faults, policy blocks, billing, auth, context, and disk errors always veto rate-limit
  // classification across the structured code, primary failure, and turn error messages.
  if (
    isVetoedRateLimitFailure({
      code,
      message: primaryMessage,
      errorMessages: input.errorMessages,
    })
  ) {
    return null;
  }

  if (input.outcome.kind === "failed") {
    if (code && STRUCTURED_LIMIT_CODES.has(code.toLowerCase())) {
      const display = primaryMessage || code;
      const resetAtMs = parseResetInstant(display, input.nowMs);
      const isSub =
        resetAtMs !== null ||
        SUBSCRIPTION_LIMIT_PATTERNS.some((pattern) => pattern.test(display)) ||
        /usage_limit|resource_exhausted/i.test(code);
      return {
        message: display.slice(0, 600),
        resetAtMs,
        structured: true,
        transient: !isSub,
        windowKind: inferWindowKindFromText(display),
      };
    }

    if (primaryMessage && matchesLimitText(primaryMessage, MAX_ERROR_NOTICE_CHARS, false)) {
      const resetAtMs = parseResetInstant(primaryMessage, input.nowMs);
      const isSub =
        resetAtMs !== null ||
        SUBSCRIPTION_LIMIT_PATTERNS.some((pattern) => pattern.test(primaryMessage));
      return {
        message: primaryMessage.slice(0, 600),
        resetAtMs,
        structured: true,
        transient: !isSub,
        windowKind: inferWindowKindFromText(primaryMessage),
      };
    }
  }

  for (const errText of input.errorMessages) {
    if (matchesLimitText(errText, MAX_ERROR_NOTICE_CHARS, false)) {
      const resetAtMs = parseResetInstant(errText, input.nowMs);
      const isSub =
        resetAtMs !== null || SUBSCRIPTION_LIMIT_PATTERNS.some((pattern) => pattern.test(errText));
      return {
        message: errText.trim().slice(0, 600),
        resetAtMs,
        structured: true,
        transient: !isSub,
        windowKind: inferWindowKindFromText(errText),
      };
    }
  }

  const closing = input.closingAssistantText.trim();
  if (
    closing &&
    isDiagnosticAssistantLimitNotice(closing) &&
    matchesLimitText(closing, MAX_ASSISTANT_NOTICE_CHARS, true)
  ) {
    const resetAtMs = parseResetInstant(closing, input.nowMs);
    const isSub =
      resetAtMs !== null || SUBSCRIPTION_LIMIT_PATTERNS.some((pattern) => pattern.test(closing));
    return {
      message: closing.slice(0, 600),
      resetAtMs,
      structured: false,
      transient: !isSub,
      windowKind: inferWindowKindFromText(closing),
    };
  }

  return null;
}

export function isRateLimitFailureText(text: string | null | undefined): boolean {
  const trimmed = text?.trim() ?? "";
  if (!trimmed) return false;
  // Strip legacy history header prefix before evaluating wrapped content.
  const body = trimmed.replace(/^\*\*执行出错\*\*\s*/, "").trim();
  if (!body || body.length > MAX_ERROR_NOTICE_CHARS) return false;
  if (HARD_FAULT_PATTERNS.some((pattern) => pattern.test(body))) return false;
  if (CYBER_POLICY_TEXT_PATTERNS.some((pattern) => pattern.test(body))) return false;
  if (WRAPPED_QUOTA_ESCALATION_PATTERNS.some((pattern) => pattern.test(body))) {
    return true;
  }
  return matchesLimitText(body, MAX_ERROR_NOTICE_CHARS, false);
}

export function isHardFaultSummary(summary: FailureSummaryLike | null | undefined): boolean {
  if (!summary) return false;
  if (typeof summary.disposition === "string" && HARD_FAULT_DISPOSITIONS.has(summary.disposition)) {
    return true;
  }
  if (typeof summary.category === "string" && HARD_FAULT_CATEGORIES.has(summary.category)) {
    return true;
  }
  return false;
}

export function resolveFailureKind(input: {
  readonly explicit?: FailureKind | null;
  readonly message?: string | null;
  readonly retrySummary?: FailureSummaryLike | null;
}): FailureKind {
  if (isHardFaultSummary(input.retrySummary)) return "error";
  if (input.explicit === "error") return "error";
  if (input.explicit === "rate_limit") return "rate_limit";
  return isRateLimitFailureText(input.message) ? "rate_limit" : "error";
}
