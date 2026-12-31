import { deflateRawSync } from "node:zlib";
import type {
  StreamGuardDetectionDetail,
  StreamGuardRule,
  StreamGuardStreamKind,
} from "../shared/stream-guard";

const MAX_TAIL_CHARS = 24_576;
const MAX_CLEAN_LINE_CHARS = 8_192;
const REP_CHECK_STRIDE_CHARS = 256;
const TAIL_COLLAPSE_STRIDE_CHARS = 1_024;
const MAX_BURST_MESSAGE_KEY_CHARS = 1_024;

const UUID_RE = /\b[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\b/g;
const LONG_HEX_RE = /\b[0-9a-fA-F]{16,}\b/g;
const ISO_TS_RE = /\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\b/g;
const DIGITS_RE = /\d+/g;

const SYSTEM_PREAMBLE_RE = /^The following is a <SYSTEM_MESSAGE> not actually sent by the user\./;
const SYSTEM_MESSAGE_OPEN_RE = /^<SYSTEM_MESSAGE>[ \t]*$/;
const SYSTEM_MESSAGE_BODY_RE = /^[ \t]*\[Message\]\s+timestamp=/;
const BARE_USER_LINE_RE = /^user[ \t]*$/;
const USER_REQUEST_OPEN_RE = /^[ \t]*<USER_REQUEST>[ \t]*$/;
const USER_REQUEST_CLOSE_RE = /^<\/USER_REQUEST>[ \t]*$/;
const ADDITIONAL_METADATA_OPEN_RE = /^[ \t]*<ADDITIONAL_METADATA>[ \t]*$/;
const ADDITIONAL_METADATA_CLOSE_RE = /^[ \t]*<\/ADDITIONAL_METADATA>[ \t]*$/;
const ADDITIONAL_METADATA_BODY_RE = /^[ \t]*The current local time is:/;
const PASEO_MESSAGE_OPEN_RE = /^<paseo-message\s+kind="[^"]+"\s+message-id="[^"]+"/;
const USER_REQUEST_CORROBORATOR_RE =
  /^(?:<\/USER_REQUEST>[ \t]*$|<ADDITIONAL_METADATA>[ \t]*$|<paseo-message\s+kind=)/;
const CHAT_TOKEN_TURN_OPENER_RE =
  /^(?:<\|im_start\|>(?:system|user|assistant)\b|<\|start_of_turn\|>(?:user|model)\b)/;
const BARE_CHAT_CONTROL_TOKEN_LINE_RE =
  /^<\|(?:im_start|im_end|endoftext|eot_id|start_of_turn|end_of_turn)\|>(?:[ \t]*|[ \t]+(?:system|user|assistant|model)\b.*)$/;

const MARKDOWN_TABLE_LINE_RE = /^\s*\|.*\|\s*$/;
const DIFF_LINE_RE = /^(?:[+-](?![+-]{2}\s)|@@\s)/;
const LOG_PREFIX_LINE_RE =
  /^\s*(?:\[\d|\d{2}:\d{2}:\d{2}|\d{4}-\d{2}-\d{2}[T ]|(?:INFO|WARN|WARNING|ERROR|DEBUG|TRACE|DONE|OK|PASS|FAIL|STEP|PROGRESS)\b)/i;
const PROGRESS_STATUS_LINE_RE =
  /^\s*(?:[-*]\s+)?(?:Processed|Processing|Checked|Checking|Validated|Validating|Completed|Completing|Built|Building|Uploaded|Uploading|Downloaded|Downloading|Synced|Syncing|Scanned|Scanning|Updated|Updating|Created|Creating|Deleted|Deleting|Skipped|Skipping|Saved|Saving|Loaded|Loading|Parsed|Parsing|Tested|Testing|Verified|Verifying|Imported|Importing|Exported|Exporting|Running|Finished|Item|Row|Case|Batch|Chunk|File|Page|Record|Line|Task|Job|已处理|正在处理|已完成|已检查|已校验|正在同步|已跳过)\b/i;
const BOUNDED_PROGRESS_RE = /(?:\b\d+\s*(?:of|\/)\s*\d+\b|\b\d{1,3}%)/i;
const NATURAL_WORD_CHARS_RE = /[\p{L}\p{Script=Han}]/gu;

interface FenceState {
  inFence: boolean;
  fenceChar: "`" | "~" | "";
  fenceLen: number;
}

interface PeriodMatch {
  readonly span: number;
  readonly period: number;
  readonly repetitions: number;
}

function parseFenceMarker(line: string): { char: "`" | "~"; len: number; rest: string } | null {
  let spaces = 0;
  while (spaces < line.length && spaces < 4 && line[spaces] === " ") spaces += 1;
  if (spaces > 3 || spaces >= line.length) return null;
  const ch = line[spaces];
  if (ch !== "`" && ch !== "~") return null;
  let end = spaces;
  while (end < line.length && line[end] === ch) end += 1;
  const len = end - spaces;
  if (len < 3) return null;
  return { char: ch, len, rest: line.slice(end) };
}

/**
 * Masks inline code spans on one line while tracking multi-backtick spans that may continue across
 * lines inside the same paragraph (terminated on blank lines per CommonMark).
 */
function stripInlineCodeSpans(
  line: string,
  openTickCount: number,
): { cleaned: string; openTickCount: number } {
  if (line.trim().length === 0) {
    return { cleaned: line, openTickCount: 0 };
  }
  if (openTickCount === 0 && !line.includes("`")) {
    return { cleaned: line, openTickCount: 0 };
  }
  let out = "";
  let i = 0;
  let ticksOpen = openTickCount;
  while (i < line.length) {
    if (line[i] === "`") {
      let end = i;
      while (end < line.length && line[end] === "`") end += 1;
      const runLen = end - i;
      if (ticksOpen === 0) {
        ticksOpen = runLen;
        out += " ";
      } else if (runLen === ticksOpen) {
        ticksOpen = 0;
        out += " ";
      }
      i = end;
      continue;
    }
    if (ticksOpen === 0) {
      out += line[i];
    }
    i += 1;
  }
  return { cleaned: out, openTickCount: ticksOpen };
}

function appendBounded(buffer: string, addition: string, maxChars: number): string {
  if (!addition) return buffer;
  if (addition.length >= maxChars) {
    return addition.slice(addition.length - maxChars);
  }
  const combined = buffer + addition;
  return combined.length > maxChars ? combined.slice(combined.length - maxChars) : combined;
}

/**
 * Computes the Z-array over the reversed UTF-16 code units of `input` directly without allocating
 * a reversed string. `z[p]` is the longest common suffix length between `input` and `input[0..n-p]`.
 */
export function computeReversedZArray(input: string): Int32Array {
  const n = input.length;
  const last = n - 1;
  const z = new Int32Array(n);
  let left = 0;
  let right = 0;
  for (let i = 1; i < n; i += 1) {
    let k = i < right ? Math.min(right - i, z[i - left] ?? 0) : 0;
    while (i + k < n && input.charCodeAt(last - k) === input.charCodeAt(last - i - k)) {
      k += 1;
    }
    z[i] = k;
    if (i + k > right) {
      left = i;
      right = i + k;
    }
  }
  return z;
}

/**
 * Direct O(1)-allocation detector for micro-periods (`1..15` chars). Checks exact suffix match for
 * each small period directly without building a full Z-array.
 */
function findMicroTailPeriod(
  tail: string,
  minReps: number,
  minSpan: number,
): PeriodMatch | null {
  let end = tail.length;
  while (end > 0 && (tail.charCodeAt(end - 1) === 10 || tail.charCodeAt(end - 1) === 13)) {
    end -= 1;
  }
  if (end < minSpan) return null;
  const last = end - 1;
  let best: PeriodMatch | null = null;
  for (let p = 1; p <= 15; p += 1) {
    if (tail.charCodeAt(last) !== tail.charCodeAt(last - p)) continue;
    if (p > 1 && tail.charCodeAt(last - 1) !== tail.charCodeAt(last - 1 - p)) continue;
    let matched = 0;
    while (
      p + matched < end &&
      tail.charCodeAt(last - matched) === tail.charCodeAt(last - p - matched)
    ) {
      matched += 1;
    }
    const span = p + matched;
    if (span >= minSpan) {
      const repetitions = span / p;
      if (repetitions >= minReps && (!best || span > best.span)) {
        best = { span, period: p, repetitions };
      }
    }
  }
  return best;
}

/**
 * Finds the longest exact contiguous periodic suffix of `tail` whose period `p` lies in
 * `[minPeriod, maxPeriod]` and satisfies `predicate(period, span, reps)`.
 * Uses a lossless multi-occurrence `lastIndexOf` prefilter so non-repeating tails skip O(W) Z-work.
 */
export function findTailPeriod(
  tail: string,
  minPeriod: number,
  maxPeriod: number,
  minSpan: number,
  minRequiredReps: number,
  predicate: (period: number, span: number, repetitions: number) => boolean,
): PeriodMatch | null {
  const n = tail.length;
  if (n < minSpan) return null;
  const effectiveMax = Math.min(maxPeriod, Math.floor(n / Math.max(2, Math.floor(minRequiredReps))));
  if (effectiveMax < minPeriod) return null;

  const needleLen = Math.min(24, minPeriod);
  const needle = tail.slice(n - needleLen);
  const firstPrev = tail.lastIndexOf(needle, n - needleLen - minPeriod);
  if (firstPrev < Math.max(0, n - needleLen - effectiveMax)) return null;
  if (minRequiredReps >= 3) {
    const secondPrev = tail.lastIndexOf(needle, firstPrev - 1);
    if (secondPrev < Math.max(0, n - needleLen - effectiveMax * 2)) return null;
  }

  const z = computeReversedZArray(tail);
  let best: PeriodMatch | null = null;
  for (let p = minPeriod; p <= effectiveMax; p += 1) {
    const span = p + (z[p] ?? 0);
    if (span < minSpan) continue;
    const repetitions = span / p;
    if (repetitions < minRequiredReps) continue;
    if (best && span <= best.span) continue;
    if (!predicate(p, span, repetitions)) continue;
    best = { span, period: p, repetitions };
  }
  return best;
}

function sliceCompleteLinesTail(text: string, maxChars: number): string {
  const start = Math.max(0, text.length - maxChars);
  let sample = text.slice(start);
  if (start > 0) {
    const firstNl = sample.indexOf("\n");
    if (firstNl >= 0 && firstNl + 1 < sample.length) {
      sample = sample.slice(firstNl + 1);
    }
  }
  const lastNl = sample.lastIndexOf("\n");
  if (lastNl > 0 && lastNl < sample.length - 1) {
    sample = sample.slice(0, lastNl);
  }
  return sample;
}

function classifyUnitSyntax(unit: string): {
  isTableOrDiff: boolean;
  isLogLike: boolean;
  isProgressStatus: boolean;
  naturalCharCount: number;
} {
  const lines = unit
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length === 0) {
    return {
      isTableOrDiff: false,
      isLogLike: false,
      isProgressStatus: false,
      naturalCharCount: 0,
    };
  }
  let tableCount = 0;
  let diffCount = 0;
  let logCount = 0;
  let progressCount = 0;
  for (const line of lines) {
    if (MARKDOWN_TABLE_LINE_RE.test(line)) tableCount += 1;
    if (DIFF_LINE_RE.test(line)) diffCount += 1;
    if (LOG_PREFIX_LINE_RE.test(line)) logCount += 1;
    if (PROGRESS_STATUS_LINE_RE.test(line) || BOUNDED_PROGRESS_RE.test(line)) {
      progressCount += 1;
    }
  }
  const threshold = lines.length * 0.75;
  const naturalMatches = unit.match(NATURAL_WORD_CHARS_RE);
  return {
    isTableOrDiff: tableCount >= threshold || diffCount >= threshold,
    isLogLike: logCount >= threshold,
    isProgressStatus: progressCount >= threshold,
    naturalCharCount: naturalMatches ? naturalMatches.length : 0,
  };
}

function hasStrictlyProgressingTimestamps(text: string): boolean {
  const matches = text.match(ISO_TS_RE);
  if (!matches || matches.length < 3) return false;
  let increasing = 0;
  let pairs = 0;
  let prevMs = Date.parse(matches[0]!);
  for (let i = 1; i < matches.length; i += 1) {
    const curMs = Date.parse(matches[i]!);
    if (Number.isFinite(prevMs) && Number.isFinite(curMs)) {
      pairs += 1;
      if (curMs > prevMs) increasing += 1;
    }
    prevMs = curMs;
  }
  return pairs >= 2 && increasing / pairs >= 0.6;
}

function hasMonotonicLineProgression(lines: readonly string[]): boolean {
  if (lines.length < 4) return false;
  let pairs = 0;
  let progressive = 0;
  for (let i = 1; i < lines.length; i += 1) {
    const a = lines[i - 1]!;
    const b = lines[i]!;
    if (a === b) continue;
    const skeletonA = a.replace(DIGITS_RE, "#");
    const skeletonB = b.replace(DIGITS_RE, "#");
    if (skeletonA !== skeletonB) continue;
    const numsA = a.match(DIGITS_RE);
    const numsB = b.match(DIGITS_RE);
    if (!numsA || !numsB || numsA.length !== numsB.length) continue;
    pairs += 1;
    let sawIncrease = false;
    let sawDecrease = false;
    for (let j = 0; j < numsA.length; j += 1) {
      const na = Number(numsA[j]);
      const nb = Number(numsB[j]);
      if (!Number.isFinite(na) || !Number.isFinite(nb)) continue;
      if (nb > na) sawIncrease = true;
      else if (nb < na) sawDecrease = true;
    }
    if (sawIncrease && !sawDecrease) progressive += 1;
  }
  return pairs >= 3 && progressive / pairs >= 0.6;
}

function normalizeVolatileIds(input: string, maskTimestamps: boolean): string {
  let out = input.replace(UUID_RE, "<U>").replace(LONG_HEX_RE, "<H>");
  if (maskTimestamps) {
    out = out.replace(ISO_TS_RE, "<T>");
  }
  return out;
}

function checkCollapseOnWindow(
  windowText: string,
  options: {
    readonly minLineLen: number;
    readonly minLineCount: number;
    readonly minLineRepeat: number;
    readonly requiredRepeatShare: number;
    readonly maxUniqueRatio: number;
    readonly maxRatio: number;
    readonly allowTableOrDiff: boolean;
  },
): number | null {
  const rawLines = windowText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length >= options.minLineLen);
  if (rawLines.length < options.minLineCount) return null;
  if (!options.allowTableOrDiff) {
    const syntax = classifyUnitSyntax(rawLines.join("\n"));
    if (syntax.isTableOrDiff) return null;
  }
  if (hasMonotonicLineProgression(rawLines)) return null;

  const counts = new Map<string, number>();
  for (const line of rawLines) {
    const key = normalizeVolatileIds(line, false);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  let repeatedLines = 0;
  for (const count of counts.values()) {
    if (count >= options.minLineRepeat) repeatedLines += count;
  }
  const repeatShare = repeatedLines / rawLines.length;
  const uniqueRatio = counts.size / rawLines.length;
  if (repeatShare < options.requiredRepeatShare || uniqueRatio > options.maxUniqueRatio) {
    return null;
  }
  const rawBuf = Buffer.from(windowText, "utf8");
  const ratio = deflateRawSync(rawBuf).length / Math.max(1, rawBuf.length);
  return ratio < options.maxRatio ? ratio : null;
}

export class StreamSegmentDetector {
  private readonly streamKind: StreamGuardStreamKind;
  private fence: FenceState = { inFence: false, fenceChar: "", fenceLen: 0 };
  private openInlineTicks = 0;
  private pendingLine = "";
  private pendingLineTruncated = false;
  private prevCleanLine: string | null = null;
  private sawUserRequestOpen = false;
  private sawAdditionalMetadataOpen = false;
  private bareChatTokenLines = 0;
  private rawTail = "";
  private proseTail = "";
  private totalChars = 0;
  private lastRepCheckChars = 0;
  private lastCollapseCheckChars = 0;
  private tripped: StreamGuardDetectionDetail | null = null;

  constructor(streamKind: StreamGuardStreamKind) {
    this.streamKind = streamKind;
  }

  get observedChars(): number {
    return this.totalChars;
  }

  get result(): StreamGuardDetectionDetail | null {
    return this.tripped;
  }

  reset(): void {
    this.fence = { inFence: false, fenceChar: "", fenceLen: 0 };
    this.openInlineTicks = 0;
    this.pendingLine = "";
    this.pendingLineTruncated = false;
    this.prevCleanLine = null;
    this.sawUserRequestOpen = false;
    this.sawAdditionalMetadataOpen = false;
    this.bareChatTokenLines = 0;
    this.rawTail = "";
    this.proseTail = "";
    this.totalChars = 0;
    this.lastRepCheckChars = 0;
    this.lastCollapseCheckChars = 0;
    this.tripped = null;
  }

  push(delta: string): StreamGuardDetectionDetail | null {
    if (this.tripped || !delta) return this.tripped;
    this.totalChars += delta.length;
    this.rawTail = appendBounded(this.rawTail, delta, MAX_TAIL_CHARS);

    // Incrementally advance line-by-line fence, blockquote, inline-code, and role-leak checks.
    const lineLeak = this.ingestLines(delta);
    if (lineLeak) {
      this.tripped = {
        rule: lineLeak,
        streamKind: this.streamKind,
        observedChars: this.totalChars,
      };
      return this.tripped;
    }

    // Also inspect un-newlined pending line for deterministic single-line turn openers / bodies.
    const pendingLeak = this.checkPendingLineLeak();
    if (pendingLeak) {
      this.tripped = {
        rule: pendingLeak,
        streamKind: this.streamKind,
        observedChars: this.totalChars,
      };
      return this.tripped;
    }

    if (this.totalChars - this.lastRepCheckChars >= REP_CHECK_STRIDE_CHARS) {
      this.lastRepCheckChars = this.totalChars;
      const runCollapse =
        this.totalChars - this.lastCollapseCheckChars >= TAIL_COLLAPSE_STRIDE_CHARS;
      if (runCollapse) this.lastCollapseCheckChars = this.totalChars;
      const repHit = this.checkRepetition(runCollapse);
      if (repHit) {
        this.tripped = repHit;
        return this.tripped;
      }
    }
    return null;
  }

  /** Evaluates any remaining trailing line / tail bytes (useful for offline replay & tests). */
  flush(): StreamGuardDetectionDetail | null {
    if (this.tripped) return this.tripped;
    if (this.pendingLine.length > 0) {
      const pending = this.pendingLine;
      this.pendingLine = "";
      this.pendingLineTruncated = false;
      const leakRule = this.processCompletedLine(pending);
      if (leakRule) {
        this.tripped = {
          rule: leakRule,
          streamKind: this.streamKind,
          observedChars: this.totalChars,
        };
        return this.tripped;
      }
    }
    if (this.totalChars > this.lastRepCheckChars || this.totalChars > this.lastCollapseCheckChars) {
      this.lastRepCheckChars = this.totalChars;
      this.lastCollapseCheckChars = this.totalChars;
      const repHit = this.checkRepetition(true);
      if (repHit) {
        this.tripped = repHit;
        return this.tripped;
      }
    }
    return null;
  }

  private ingestLines(delta: string): StreamGuardRule | null {
    let start = 0;
    for (let i = 0; i < delta.length; i += 1) {
      if (delta.charCodeAt(i) !== 10) continue; // '\n'
      const rawLine = this.pendingLineTruncated
        ? this.pendingLine
        : this.pendingLine + delta.slice(start, i);
      this.pendingLine = "";
      this.pendingLineTruncated = false;
      const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
      const leakRule = this.processCompletedLine(line);
      if (leakRule) return leakRule;
      start = i + 1;
    }
    if (start < delta.length && !this.pendingLineTruncated) {
      const remainder = delta.slice(start);
      const room = MAX_CLEAN_LINE_CHARS - this.pendingLine.length;
      if (remainder.length > room) {
        this.pendingLine += remainder.slice(0, room);
        this.pendingLineTruncated = true;
      } else {
        this.pendingLine += remainder;
      }
    }
    return null;
  }

  private processCompletedLine(line: string): StreamGuardRule | null {
    const marker = parseFenceMarker(line);
    if (marker) {
      if (!this.fence.inFence) {
        if (marker.char === "~" || !marker.rest.includes("`")) {
          this.fence = { inFence: true, fenceChar: marker.char, fenceLen: marker.len };
          this.openInlineTicks = 0;
          return null;
        }
      } else if (
        marker.char === this.fence.fenceChar &&
        marker.len >= this.fence.fenceLen &&
        marker.rest.trim().length === 0
      ) {
        this.fence = { inFence: false, fenceChar: "", fenceLen: 0 };
        this.openInlineTicks = 0;
        return null;
      }
    }
    if (this.fence.inFence) return null;

    const trimmedStart = line.trimStart();
    if (trimmedStart.startsWith(">")) {
      this.openInlineTicks = 0;
      return null;
    }

    const { cleaned, openTickCount } = stripInlineCodeSpans(line, this.openInlineTicks);
    this.openInlineTicks = openTickCount;
    if (openTickCount > 0) return null;

    // Accumulate syntax-isolated prose tail (no fences, no blockquotes, inline code stripped).
    this.proseTail = appendBounded(this.proseTail, `${cleaned}\n`, MAX_TAIL_CHARS);

    // O(1) incremental forged-envelope detection across both assistant and reasoning streams.
    return this.evaluateCleanLineForRoleLeak(cleaned);
  }

  private evaluateCleanLineForRoleLeak(line: string): StreamGuardRule | null {
    const prev = this.prevCleanLine;
    this.prevCleanLine = line;

    if (SYSTEM_PREAMBLE_RE.test(line)) {
      return "role_tag_system_preamble";
    }
    if (prev !== null && SYSTEM_MESSAGE_OPEN_RE.test(prev) && SYSTEM_MESSAGE_BODY_RE.test(line)) {
      return "role_tag_system_message";
    }
    if (prev !== null && BARE_USER_LINE_RE.test(prev) && USER_REQUEST_OPEN_RE.test(line)) {
      return "role_tag_user_request_turn";
    }
    if (
      prev !== null &&
      USER_REQUEST_CLOSE_RE.test(prev) &&
      ADDITIONAL_METADATA_OPEN_RE.test(line)
    ) {
      return "role_tag_user_request_metadata_tail";
    }
    if (
      prev !== null &&
      ADDITIONAL_METADATA_OPEN_RE.test(prev) &&
      ADDITIONAL_METADATA_BODY_RE.test(line)
    ) {
      return "role_tag_additional_metadata";
    }
    if (PASEO_MESSAGE_OPEN_RE.test(line)) {
      return "role_tag_paseo_message";
    }
    if (USER_REQUEST_OPEN_RE.test(line)) {
      if (this.sawUserRequestOpen) {
        return "role_tag_user_request_envelope";
      }
      this.sawUserRequestOpen = true;
    } else if (this.sawUserRequestOpen && USER_REQUEST_CORROBORATOR_RE.test(line)) {
      return "role_tag_user_request_envelope";
    }
    if (ADDITIONAL_METADATA_OPEN_RE.test(line)) {
      this.sawAdditionalMetadataOpen = true;
    } else if (this.sawAdditionalMetadataOpen && ADDITIONAL_METADATA_CLOSE_RE.test(line)) {
      return "role_tag_additional_metadata";
    }
    if (CHAT_TOKEN_TURN_OPENER_RE.test(line)) {
      return "role_tag_chat_token";
    }
    if (BARE_CHAT_CONTROL_TOKEN_LINE_RE.test(line.trim())) {
      this.bareChatTokenLines += 1;
      if (this.bareChatTokenLines >= 4) {
        return "role_tag_chat_token";
      }
    }
    return null;
  }

  private checkPendingLineLeak(): StreamGuardRule | null {
    if (this.fence.inFence || this.openInlineTicks > 0) return null;
    if (this.pendingLine.length < 18) return null;
    const raw = this.pendingLine.endsWith("\r") ? this.pendingLine.slice(0, -1) : this.pendingLine;
    if (raw.trimStart().startsWith(">")) return null;
    const { cleaned, openTickCount } = stripInlineCodeSpans(raw, 0);
    if (openTickCount > 0) return null;

    if (SYSTEM_PREAMBLE_RE.test(cleaned)) {
      return "role_tag_system_preamble";
    }
    if (PASEO_MESSAGE_OPEN_RE.test(cleaned)) {
      return "role_tag_paseo_message";
    }
    if (
      CHAT_TOKEN_TURN_OPENER_RE.test(cleaned) &&
      (cleaned.length >= 22 || /\s/.test(cleaned.slice(12)))
    ) {
      return "role_tag_chat_token";
    }
    if (
      this.prevCleanLine !== null &&
      SYSTEM_MESSAGE_OPEN_RE.test(this.prevCleanLine) &&
      SYSTEM_MESSAGE_BODY_RE.test(cleaned)
    ) {
      return "role_tag_system_message";
    }
    if (
      this.prevCleanLine !== null &&
      ADDITIONAL_METADATA_OPEN_RE.test(this.prevCleanLine) &&
      ADDITIONAL_METADATA_BODY_RE.test(cleaned)
    ) {
      return "role_tag_additional_metadata";
    }
    return null;
  }

  private getEffectiveProseTail(): string {
    if (this.fence.inFence || this.openInlineTicks > 0 || !this.pendingLine) {
      return this.proseTail;
    }
    const raw = this.pendingLine.endsWith("\r") ? this.pendingLine.slice(0, -1) : this.pendingLine;
    if (raw.trimStart().startsWith(">")) return this.proseTail;
    const { cleaned, openTickCount } = stripInlineCodeSpans(raw, 0);
    if (openTickCount > 0 || !cleaned) return this.proseTail;
    return appendBounded(this.proseTail, cleaned, MAX_TAIL_CHARS);
  }

  private checkRepetition(runCollapse: boolean): StreamGuardDetectionDetail | null {
    const prose = this.getEffectiveProseTail();

    // --- 1. Unquoted prose-layer repetition checks (fences, blockquotes, inline code excluded) ---
    if (prose.length >= 600) {
      // R1a (prose): Micro-period exact character/token floods (p in 1..15).
      const r1a = findMicroTailPeriod(prose, 50, 600);
      if (r1a) {
        return {
          rule: "exact_micro_loop",
          streamKind: this.streamKind,
          observedChars: this.totalChars,
          period: r1a.period,
          repetitions: r1a.repetitions,
          span: r1a.span,
        };
      }

      // R1b (prose): Exact phrase / line / multi-paragraph block loop (p in 16..4096).
      const r1b = findTailPeriod(prose, 16, 4_096, 1_200, 4, (p, span, reps) => {
        const completeSample = sliceCompleteLinesTail(
          prose,
          Math.min(prose.length, Math.max(p * 4, 1_024)),
        );
        const syntax = classifyUnitSyntax(completeSample);
        if (syntax.isTableOrDiff) {
          return reps >= 60 && span >= 6_000;
        }
        return (reps >= 6 && span >= 1_200) || (p >= 400 && reps >= 4 && span >= 2_000);
      });
      if (r1b) {
        return {
          rule: "exact_block_loop",
          streamKind: this.streamKind,
          observedChars: this.totalChars,
          period: r1b.period,
          repetitions: r1b.repetitions,
          span: r1b.span,
        };
      }

      // R2 (prose): Template-normalized periodic loop (UUID & long hex IDs masked; timestamps
      // masked ONLY when stagnant/non-progressing so advancing polling logs never false-positive).
      if (prose.length >= 1_200) {
        const maskTimestamps = !hasStrictlyProgressingTimestamps(prose);
        const normalized = normalizeVolatileIds(prose, maskTimestamps);
        if (normalized !== prose) {
          const r2 = findTailPeriod(normalized, 36, 4_096, 800, 4, (p, span, reps) => {
            const unit = normalized.slice(normalized.length - p);
            const rawUnit = sliceCompleteLinesTail(
              prose,
              Math.min(prose.length, Math.max(p * 4, 1_024)),
            );
            const syntax = classifyUnitSyntax(rawUnit);
            if (syntax.isTableOrDiff || syntax.isLogLike) {
              return reps >= 60 && span >= 4_800;
            }
            const withoutPlaceholders = unit.replace(/<[UHT]>/g, "").trim();
            if (withoutPlaceholders.length < 24) return false;
            return (reps >= 5 && span >= 800) || (p >= 300 && reps >= 4 && span >= 1_600);
          });
          if (r2) {
            return {
              rule: "template_block_loop",
              streamKind: this.streamKind,
              observedChars: this.totalChars,
              period: r2.period,
              repetitions: r2.repetitions,
              span: r2.span,
            };
          }
        }
      }

      // R3 (prose): Numbered prose runaway loop (outside fences/blockquotes/inline-code/tables/
      // diffs/logs/progress counters/advancing timestamps ONLY).
      if (prose.length >= 1_200 && !hasStrictlyProgressingTimestamps(prose)) {
        const digitNormalized = prose.replace(DIGITS_RE, "<N>");
        if (digitNormalized !== prose) {
          const r3 = findTailPeriod(digitNormalized, 48, 2_048, 1_200, 12, (p, span, reps) => {
            const qualifies =
              (p >= 96 && reps >= 12 && span >= 2_400) ||
              (p >= 48 && reps >= 15 && span >= 1_200);
            if (!qualifies) return false;
            const rawTailSample = sliceCompleteLinesTail(
              prose,
              Math.min(prose.length, Math.max(p * 6, 1_024)),
            );
            const syntax = classifyUnitSyntax(rawTailSample);
            return (
              !syntax.isTableOrDiff &&
              !syntax.isLogLike &&
              !syntax.isProgressStatus &&
              syntax.naturalCharCount >= 32
            );
          });
          if (r3) {
            return {
              rule: "numbered_prose_loop",
              streamKind: this.streamKind,
              observedChars: this.totalChars,
              period: r3.period,
              repetitions: r3.repetitions,
              span: r3.span,
            };
          }
        }
      }

      // R4 (prose): Non-periodic / oscillating tail collapse — both normal lines (>=12 chars)
      // and short-line floods (e.g. READY / NO_REPLY / DONE / ...).
      if (runCollapse && prose.length >= 4_096) {
        const windowText = prose.slice(prose.length - 4_096);
        const normalRatio = checkCollapseOnWindow(windowText, {
          minLineLen: 12,
          minLineCount: 24,
          minLineRepeat: 4,
          requiredRepeatShare: 0.8,
          maxUniqueRatio: 0.15,
          maxRatio: 0.13,
          allowTableOrDiff: false,
        });
        if (normalRatio !== null) {
          return {
            rule: "tail_collapse",
            streamKind: this.streamKind,
            observedChars: this.totalChars,
            span: windowText.length,
            compressionRatio: normalRatio,
          };
        }
        const shortRatio = checkCollapseOnWindow(windowText, {
          minLineLen: 1,
          minLineCount: 80,
          minLineRepeat: 10,
          requiredRepeatShare: 0.9,
          maxUniqueRatio: 0.08,
          maxRatio: 0.15,
          allowTableOrDiff: false,
        });
        if (shortRatio !== null) {
          return {
            rule: "tail_collapse",
            streamKind: this.streamKind,
            observedChars: this.totalChars,
            span: windowText.length,
            compressionRatio: shortRatio,
          };
        }
      }
    }

    // --- 2. High-threshold raw backstop for infinite runaways trapped inside code fences,
    //        inline code, or blockquotes (spares legitimate fixtures / JSON / 1024-bit literals) ---
    const raw = this.rawTail;
    if (raw.length >= 12_000) {
      const r1aRaw = findMicroTailPeriod(raw, 1_000, 12_000);
      if (r1aRaw) {
        return {
          rule: "exact_micro_loop",
          streamKind: this.streamKind,
          observedChars: this.totalChars,
          period: r1aRaw.period,
          repetitions: r1aRaw.repetitions,
          span: r1aRaw.span,
        };
      }
    }
    if (raw.length >= 16_000) {
      const r1bRaw = findTailPeriod(raw, 32, 4_096, 16_000, 16, (p, span, reps) => {
        return (reps >= 24 && span >= 16_000) || (p >= 500 && reps >= 16 && span >= 16_000);
      });
      if (r1bRaw) {
        return {
          rule: "exact_block_loop",
          streamKind: this.streamKind,
          observedChars: this.totalChars,
          period: r1bRaw.period,
          repetitions: r1bRaw.repetitions,
          span: r1bRaw.span,
        };
      }
      if (runCollapse && raw.length >= 16_384) {
        const rawWindow = raw.slice(raw.length - 16_384);
        const rawRatio = checkCollapseOnWindow(rawWindow, {
          minLineLen: 12,
          minLineCount: 96,
          minLineRepeat: 12,
          requiredRepeatShare: 0.9,
          maxUniqueRatio: 0.06,
          maxRatio: 0.05,
          allowTableOrDiff: true,
        });
        if (rawRatio !== null) {
          return {
            rule: "tail_collapse",
            streamKind: this.streamKind,
            observedChars: this.totalChars,
            span: rawWindow.length,
            compressionRatio: rawRatio,
          };
        }
      }
    }

    return null;
  }
}

export class StreamTurnDetector {
  private readonly assistant = new StreamSegmentDetector("assistant_message");
  private readonly reasoning = new StreamSegmentDetector("reasoning");
  private activeAssistantMessageId: string | undefined;
  private currentAssistantMessageText = "";
  private burstCounts = new Map<string, { count: number; chars: number }>();
  private burstTotalMessages = 0;
  private burstTotalChars = 0;
  private burstObservedChars = 0;

  resetAll(): void {
    this.assistant.reset();
    this.reasoning.reset();
    this.activeAssistantMessageId = undefined;
    this.resetBurstState();
  }

  onSegmentBoundary(): void {
    this.assistant.reset();
    this.reasoning.reset();
    this.activeAssistantMessageId = undefined;
    this.resetBurstState();
  }

  private resetBurstState(): void {
    this.currentAssistantMessageText = "";
    this.burstCounts.clear();
    this.burstTotalMessages = 0;
    this.burstTotalChars = 0;
    this.burstObservedChars = 0;
  }

  private recordCompletedAssistantMessage(): StreamGuardDetectionDetail | null {
    const trimmed = this.currentAssistantMessageText.trim();
    this.currentAssistantMessageText = "";
    if (!trimmed) return null;

    const key = normalizeVolatileIds(trimmed.slice(0, MAX_BURST_MESSAGE_KEY_CHARS), false);
    const entry = this.burstCounts.get(key) ?? { count: 0, chars: 0 };
    entry.count += 1;
    entry.chars += trimmed.length;
    this.burstCounts.set(key, entry);
    this.burstTotalMessages += 1;
    this.burstTotalChars += trimmed.length;

    // 1. Consecutive/burst identical assistant messages across distinct messageIds without tool calls.
    if (entry.count >= 12 && entry.chars >= 600) {
      return {
        rule: "exact_block_loop",
        streamKind: "assistant_message",
        observedChars: this.burstObservedChars,
        period: trimmed.length,
        repetitions: entry.count,
        span: entry.chars,
      };
    }

    // 2. Alternating / non-periodic short-message flood across distinct messageIds.
    if (this.burstTotalMessages >= 40 && this.burstTotalChars >= 600) {
      let repeatedMsgs = 0;
      for (const item of this.burstCounts.values()) {
        if (item.count >= 6) repeatedMsgs += item.count;
      }
      const repeatShare = repeatedMsgs / this.burstTotalMessages;
      const uniqueRatio = this.burstCounts.size / this.burstTotalMessages;
      if (repeatShare >= 0.85 && uniqueRatio <= 0.1) {
        return {
          rule: "tail_collapse",
          streamKind: "assistant_message",
          observedChars: this.burstObservedChars,
          span: this.burstTotalChars,
        };
      }
    }
    return null;
  }

  pushAssistant(delta: string, messageId?: string): StreamGuardDetectionDetail | null {
    if (
      messageId !== undefined &&
      this.activeAssistantMessageId !== undefined &&
      messageId !== this.activeAssistantMessageId
    ) {
      const burstHit = this.recordCompletedAssistantMessage();
      this.assistant.reset();
      if (burstHit) return burstHit;
    }
    if (messageId !== undefined) {
      this.activeAssistantMessageId = messageId;
    }
    this.burstObservedChars += delta.length;
    if (this.currentAssistantMessageText.length < MAX_BURST_MESSAGE_KEY_CHARS) {
      this.currentAssistantMessageText += delta.slice(
        0,
        MAX_BURST_MESSAGE_KEY_CHARS - this.currentAssistantMessageText.length,
      );
    }
    return this.assistant.push(delta);
  }

  pushReasoning(delta: string): StreamGuardDetectionDetail | null {
    return this.reasoning.push(delta);
  }

  flush(): StreamGuardDetectionDetail | null {
    return this.assistant.flush() ?? this.reasoning.flush();
  }
}
