import { open, readdir, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  normalizeEngine,
  type CacheStatus,
  type EngineKind,
} from "../shared/config";

export interface CacheSnapshotLike {
  provider: string;
  status?: string | null;
  cwd?: string | null;
  createdAt?: string | null;
  updatedAt?: string | null;
  lastUserMessageAt?: string | null;
  lastUsage?: {
    inputTokens?: number;
    cachedInputTokens?: number;
    contextWindowUsedTokens?: number;
  } | null;
  runtimeInfo?: {
    sessionId?: string | null;
  } | null;
  persistence?: {
    sessionId?: string | null;
    nativeHandle?: string | null;
    metadata?: Readonly<Record<string, unknown>> | null;
  } | null;
  sessionMetrics?: readonly {
    label: string;
    value: string;
  }[] | null;
}

export interface ParsedTurnCache {
  lastCallAtMs: number | null;
  hitPercent: number | null;
  turnHitPercent: number | null;
  turnCallCount: number;
  ttlMinutes?: number | null;
  latestCompactBoundary?: {
    atMs: number | null;
    preTokens: number | null;
    postTokens: number | null;
  } | null;
}

export interface ScannedTurnSample {
  engine: EngineKind;
  atMs: number;
  entryCachedTokens: number;
  entryTotalTokens: number;
  allCachedTokens: number;
  allTotalTokens: number;
  callCount: number;
  turnCount?: number;
}

export interface TelemetryCacheStats {
  fileCount: number;
  bucketCount: number;
  totalBytes: number;
  codexPathCount: number;
}

const INITIAL_TAIL_READ_BYTES = 64 * 1024;
const TAIL_READ_BYTES = 524_288;
const MAX_SCAN_FILE_BYTES = 16 * 1024 * 1024;
const STREAM_CHUNK_BYTES = 256 * 1024;
const MAX_SCAN_LINE_BYTES = 2 * 1024 * 1024;
const MAX_SCAN_FILES_PER_ENGINE = 250;
const SCAN_CONCURRENCY = 1;
const COMPACT_BUCKET_MS = 5 * 60_000;
const MAX_TAIL_STATUS_CACHE = 128;

const BUF_AGY_PLANNER = Buffer.from('"PLANNER_RESPONSE"');
const BUF_AGY_USER = Buffer.from('"USER_INPUT"');
const BUF_AGY_CHECKPOINT = Buffer.from('"CHECKPOINT"');
const BUF_AGY_TYPE_USER = Buffer.from('"type":"USER_INPUT"');
const BUF_AGY_TYPE_PLANNER = Buffer.from('"type":"PLANNER_RESPONSE"');
const BUF_AGY_STATUS_KEY = Buffer.from('"status":"');
const BUF_AGY_CREATED_KEY = Buffer.from('"created_at":"');
const BUF_AGY_INPUT_KEY = Buffer.from('"input_tokens":');
const BUF_AGY_CACHE_READ_KEY = Buffer.from('"cache_read_tokens":');
const BUF_CLAUDE_API_REQUEST_BLOB = Buffer.from('"api-request-blob"');
const BUF_CLAUDE_USAGE = Buffer.from('"usage"');
const BUF_CLAUDE_USAGE_OBJ = Buffer.from('"usage":{');
const BUF_CLAUDE_INPUT_TOKENS = Buffer.from('"input_tokens"');
const BUF_CLAUDE_COMPACT = Buffer.from('"compact_boundary"');
const BUF_CLAUDE_TYPE_USER = Buffer.from('"type":"user"');
const BUF_CLAUDE_TYPE_USER_SPACED = Buffer.from('"type": "user"');
const BUF_CLAUDE_TYPE_ASSISTANT = Buffer.from('"type":"assistant"');
const BUF_CLAUDE_MODEL_SYNTHETIC = Buffer.from('"model":"<synthetic>"');
const BUF_CLAUDE_MESSAGE = Buffer.from('"message"');
const BUF_CLAUDE_MESSAGE_OBJ = Buffer.from('"message":{');
const BUF_CLAUDE_ID_KEY = Buffer.from('"id":"');
const BUF_CLAUDE_REQ_KEY = Buffer.from('"requestId":"');
const BUF_CLAUDE_TS_KEY = Buffer.from('"timestamp":"');
const BUF_CLAUDE_CONTENT_STR = Buffer.from('"content":"');
const BUF_CLAUDE_CONTENT_ARR_TEXT = Buffer.from('"content":[{"type":"text"');
const BUF_CLAUDE_CONTENT_ARR_IMG = Buffer.from('"content":[{"type":"image"');
const BUF_CLAUDE_TOOL_RESULT = Buffer.from('"type":"tool_result"');
const BUF_CLAUDE_TOOL_USE_RESULT = Buffer.from(',"toolUseResult":');
const BUF_CLAUDE_SIDECHAIN_TRUE = Buffer.from('"isSidechain":true');
const BUF_CLAUDE_IS_META_TRUE = Buffer.from('"isMeta":true');
const BUF_CLAUDE_API_ERR_TRUE = Buffer.from('"isApiErrorMessage":true');
const BUF_CODEX_TOKEN = Buffer.from('"token_count"');
const BUF_CODEX_TASK = Buffer.from('"task_started"');
const BUF_CODEX_USER = Buffer.from('"user_message"');
const BUF_PI_MESSAGE = Buffer.from('"message"');
const BUF_PI_COMPACTION = Buffer.from('"compaction"');

interface StreamScratch {
  chunk: Buffer;
  line: Buffer;
}

function createStreamScratch(): StreamScratch {
  return {
    chunk: Buffer.allocUnsafe(STREAM_CHUNK_BYTES),
    line: Buffer.allocUnsafe(MAX_SCAN_LINE_BYTES),
  };
}

function mayMatchEngineBufferRange(
  engine: EngineKind,
  buf: Buffer,
  start: number,
  end: number,
  includeCheckpoint = false,
): boolean {
  switch (engine) {
    case "antigravity":
      return (
        findBufInRange(buf, BUF_AGY_PLANNER, start, end) !== -1 ||
        findBufInRange(buf, BUF_AGY_USER, start, end) !== -1 ||
        (includeCheckpoint && findBufInRange(buf, BUF_AGY_CHECKPOINT, start, end) !== -1)
      );
    case "claude":
      // api-request-blob entries dump full serialized API requests (often >100KB) and never carry usage or turn boundaries.
      if (
        findBufInRange(buf, BUF_CLAUDE_API_REQUEST_BLOB, start, Math.min(end, start + 64)) !== -1
      ) {
        return false;
      }
      if (
        (findBufInRange(buf, BUF_CLAUDE_USAGE, start, end) !== -1 &&
          findBufInRange(buf, BUF_CLAUDE_INPUT_TOKENS, start, end) !== -1) ||
        findBufInRange(buf, BUF_CLAUDE_COMPACT, start, end) !== -1
      ) {
        return true;
      }
      if (
        !(
          (findBufInRange(buf, BUF_CLAUDE_TYPE_USER, start, end) !== -1 ||
            findBufInRange(buf, BUF_CLAUDE_TYPE_USER_SPACED, start, end) !== -1) &&
          findBufInRange(buf, BUF_CLAUDE_MESSAGE, start, end) !== -1
        )
      ) {
        return false;
      }
      // Claude Code wraps tool results in type:"user" entries carrying top-level toolUseResult;
      // skipping them avoids decoding hundreds of MB of tool payloads that are never turn boundaries.
      if (
        findBufInRange(buf, BUF_CLAUDE_TOOL_RESULT, start, end) !== -1 &&
        findBufInRange(buf, BUF_CLAUDE_TOOL_USE_RESULT, start, end) !== -1
      ) {
        return false;
      }
      return true;
    case "codex":
      return (
        findBufInRange(buf, BUF_CODEX_TOKEN, start, end) !== -1 ||
        findBufInRange(buf, BUF_CODEX_TASK, start, end) !== -1 ||
        findBufInRange(buf, BUF_CODEX_USER, start, end) !== -1
      );
    case "omp":
    case "pi":
      return (
        findBufInRange(buf, BUF_PI_MESSAGE, start, end) !== -1 ||
        findBufInRange(buf, BUF_PI_COMPACTION, start, end) !== -1
      );
  }
}

function findBufInRange(buf: Buffer, needle: Buffer, start: number, end: number): number {
  if (start >= end || end - start < needle.length) return -1;
  const idx = buf.indexOf(needle, start);
  return idx !== -1 && idx + needle.length <= end ? idx : -1;
}

function parseAsciiUintAt(buf: Buffer, start: number, end: number): number | null {
  let i = start;
  while (i < end && (buf[i] === 0x20 || buf[i] === 0x09)) i += 1;
  if (i >= end) return null;
  let value = 0;
  let digits = 0;
  while (i < end) {
    const ch = buf[i]!;
    if (ch < 0x30 || ch > 0x39) break;
    value = value * 10 + (ch - 0x30);
    digits += 1;
    i += 1;
  }
  if (digits === 0) return null;
  if (i < end) {
    const next = buf[i]!;
    if (next === 0x2e || next === 0x65 || next === 0x45) return null;
  }
  return Number.isSafeInteger(value) ? value : null;
}

function parseAsciiDigits(buf: Buffer, start: number, count: number): number {
  let value = 0;
  for (let i = 0; i < count; i += 1) {
    const ch = buf[start + i]!;
    if (ch < 0x30 || ch > 0x39) return -1;
    value = value * 10 + (ch - 0x30);
  }
  return value;
}

function parseAsciiIsoMs(buf: Buffer, start: number, end: number): number | null {
  const len = end - start;
  if (
    len >= 20 &&
    buf[start + 4] === 0x2d &&
    buf[start + 7] === 0x2d &&
    buf[start + 10] === 0x54 &&
    buf[start + 13] === 0x3a &&
    buf[start + 16] === 0x3a &&
    buf[end - 1] === 0x5a
  ) {
    const year = parseAsciiDigits(buf, start, 4);
    const month = parseAsciiDigits(buf, start + 5, 2);
    const day = parseAsciiDigits(buf, start + 8, 2);
    const hour = parseAsciiDigits(buf, start + 11, 2);
    const minute = parseAsciiDigits(buf, start + 14, 2);
    const second = parseAsciiDigits(buf, start + 17, 2);
    if (year >= 0 && month >= 1 && day >= 1 && hour >= 0 && minute >= 0 && second >= 0) {
      let ms = 0;
      if (len === 20) {
        return Date.UTC(year, month - 1, day, hour, minute, second, 0);
      }
      if (buf[start + 19] === 0x2e) {
        const fracStart = start + 20;
        const fracEnd = end - 1;
        const fracLen = fracEnd - fracStart;
        if (fracLen >= 1) {
          let scale = 100;
          let ok = true;
          for (let i = fracStart; i < fracEnd; i += 1) {
            const ch = buf[i]!;
            if (ch < 0x30 || ch > 0x39) {
              ok = false;
              break;
            }
            if (scale >= 1) {
              ms += (ch - 0x30) * scale;
              scale = Math.floor(scale / 10);
            }
          }
          if (ok) {
            return Date.UTC(year, month - 1, day, hour, minute, second, ms);
          }
        }
      }
    }
  }
  return parseIsoMs(buf.toString("latin1", start, end));
}

function findAsciiStringEnd(buf: Buffer, valStart: number, end: number): number {
  for (let i = valStart; i < end; i += 1) {
    const ch = buf[i]!;
    if (ch === 0x5c) return -1;
    if (ch === 0x22) return i;
  }
  return -1;
}

function readAsciiStringKey(buf: Buffer, start: number, end: number, keyBuf: Buffer): string | null {
  const idx = findBufInRange(buf, keyBuf, start, end);
  if (idx === -1) return null;
  const valStart = idx + keyBuf.length;
  const valEnd = findAsciiStringEnd(buf, valStart, end);
  if (valEnd === -1) return null;
  return buf.toString("latin1", valStart, valEnd);
}

function readAsciiIsoKey(buf: Buffer, start: number, end: number, keyBuf: Buffer): number | null {
  const idx = findBufInRange(buf, keyBuf, start, end);
  if (idx === -1) return null;
  const valStart = idx + keyBuf.length;
  const valEnd = findAsciiStringEnd(buf, valStart, end);
  if (valEnd === -1) return null;
  return parseAsciiIsoMs(buf, valStart, valEnd);
}

function bufEqualsAscii(buf: Buffer, start: number, len: number, expected: string): boolean {
  if (len !== expected.length) return false;
  for (let i = 0; i < len; i += 1) {
    if (buf[start + i] !== expected.charCodeAt(i)) return false;
  }
  return true;
}

// Parse only top-level scalar token fields inside Claude's "usage":{...} object without allocating strings
// or falling back to JSON.parse when large nested "iterations":[...] arrays are present.
function parseClaudeUsageObjectBytes(
  buf: Buffer,
  openBraceIdx: number,
): { input: number; create: number; read: number } | null {
  if (buf[openBraceIdx] !== 0x7b) return null;
  let i = openBraceIdx + 1;
  let depth = 1;
  let input = 0;
  let create = 0;
  let read = 0;
  let sawInput = false;

  while (i < buf.length && depth > 0) {
    const ch = buf[i]!;
    if (ch === 0x22) {
      const keyStart = i + 1;
      i += 1;
      let escaped = false;
      while (i < buf.length) {
        const c = buf[i]!;
        if (escaped) {
          escaped = false;
        } else if (c === 0x5c) {
          escaped = true;
        } else if (c === 0x22) {
          break;
        }
        i += 1;
      }
      if (i >= buf.length) return null;
      const keyLen = i - keyStart;
      i += 1;

      if (depth === 1) {
        let j = i;
        while (j < buf.length && (buf[j] === 0x20 || buf[j] === 0x09)) j += 1;
        if (j < buf.length && buf[j] === 0x3a) {
          const valPos = j + 1;
          if (bufEqualsAscii(buf, keyStart, keyLen, "input_tokens")) {
            const parsed = parseAsciiUintAt(buf, valPos, buf.length);
            if (parsed === null) {
              if (!bufEqualsAscii(buf, valPos, 4, "null")) return null;
            } else {
              input = parsed;
              sawInput = true;
            }
          } else if (bufEqualsAscii(buf, keyStart, keyLen, "cache_creation_input_tokens")) {
            const parsed = parseAsciiUintAt(buf, valPos, buf.length);
            if (parsed === null) {
              if (!bufEqualsAscii(buf, valPos, 4, "null")) return null;
            } else {
              create = parsed;
            }
          } else if (bufEqualsAscii(buf, keyStart, keyLen, "cache_read_input_tokens")) {
            const parsed = parseAsciiUintAt(buf, valPos, buf.length);
            if (parsed === null) {
              if (!bufEqualsAscii(buf, valPos, 4, "null")) return null;
            } else {
              read = parsed;
            }
          } else if (sawInput && bufEqualsAscii(buf, keyStart, keyLen, "iterations")) {
            break;
          }
        }
      }
      continue;
    }
    if (ch === 0x7b || ch === 0x5b) {
      depth += 1;
    } else if (ch === 0x7d || ch === 0x5d) {
      depth -= 1;
    }
    i += 1;
  }

  return sawInput || create > 0 || read > 0 ? { input, create, read } : null;
}

// Byte-level fast-path extractors avoid decoding and JSON.parse-ing tens of MB of thinking/tool_use
// payloads during full 30d scans, falling back to full JSON.parse whenever layout differs.
function tryFastParseAntigravityBuffer(
  buf: Buffer,
):
  | { kind: "user_input" }
  | { kind: "planner"; atMs: number; cached: number; total: number }
  | { kind: "ignore" }
  | null {
  if (buf.length < 2 || buf[0] !== 0x7b) return null;
  const typeEnd = Math.min(buf.length, 160);
  if (findBufInRange(buf, BUF_AGY_TYPE_USER, 0, typeEnd) !== -1) {
    return { kind: "user_input" };
  }
  if (findBufInRange(buf, BUF_AGY_TYPE_PLANNER, 0, typeEnd) === -1) return null;

  const headEnd = Math.min(buf.length, 640);
  const statusIdx = findBufInRange(buf, BUF_AGY_STATUS_KEY, 0, headEnd);
  if (statusIdx !== -1) {
    const valStart = statusIdx + BUF_AGY_STATUS_KEY.length;
    const valEnd = findAsciiStringEnd(buf, valStart, headEnd);
    if (valEnd === -1) return null;
    if (!bufEqualsAscii(buf, valStart, valEnd - valStart, "DONE")) {
      return { kind: "ignore" };
    }
  }

  const atMs = readAsciiIsoKey(buf, 0, headEnd, BUF_AGY_CREATED_KEY);
  const inputIdx = findBufInRange(buf, BUF_AGY_INPUT_KEY, 0, headEnd);
  const cacheIdx = findBufInRange(buf, BUF_AGY_CACHE_READ_KEY, 0, headEnd);
  if (atMs === null || inputIdx === -1 || cacheIdx === -1) return null;
  const input = parseAsciiUintAt(buf, inputIdx + BUF_AGY_INPUT_KEY.length, headEnd);
  const cacheRead = parseAsciiUintAt(buf, cacheIdx + BUF_AGY_CACHE_READ_KEY.length, headEnd);
  if (input === null || cacheRead === null) return null;
  if (input + cacheRead <= 0) return { kind: "ignore" };
  return { kind: "planner", atMs, cached: cacheRead, total: input + cacheRead };
}

function tryFastParseClaudeBuffer(
  buf: Buffer,
):
  | { kind: "boundary" }
  | { kind: "call"; reqKey: string | null; atMs: number; cached: number; total: number }
  | { kind: "ignore" }
  | null {
  if (buf.length < 2 || buf[0] !== 0x7b) return null;
  if (buf.includes(BUF_CLAUDE_SIDECHAIN_TRUE)) {
    return { kind: "ignore" };
  }
  if (buf.includes(BUF_CLAUDE_COMPACT)) return null;

  const headEnd = Math.min(buf.length, 512);
  const usageIdx = buf.lastIndexOf(BUF_CLAUDE_USAGE_OBJ);
  if (usageIdx !== -1) {
    if (buf.includes(BUF_CLAUDE_API_ERR_TRUE)) {
      return { kind: "ignore" };
    }
    const endStart = Math.max(0, buf.length - 1536);
    const hasAssistantType =
      findBufInRange(buf, BUF_CLAUDE_TYPE_ASSISTANT, 0, headEnd) !== -1 ||
      findBufInRange(buf, BUF_CLAUDE_TYPE_ASSISTANT, endStart, buf.length) !== -1;
    if (!hasAssistantType) {
      return null;
    }
    if (
      findBufInRange(buf, BUF_CLAUDE_MODEL_SYNTHETIC, 0, headEnd) !== -1 ||
      findBufInRange(buf, BUF_CLAUDE_MODEL_SYNTHETIC, endStart, buf.length) !== -1
    ) {
      return { kind: "ignore" };
    }

    const usage = parseClaudeUsageObjectBytes(buf, usageIdx + '"usage":'.length);
    if (!usage) return null;
    const total = usage.read + usage.create + usage.input;
    if (total <= 0) return { kind: "ignore" };

    const atMs =
      readAsciiIsoKey(buf, endStart, buf.length, BUF_CLAUDE_TS_KEY) ??
      readAsciiIsoKey(buf, 0, headEnd, BUF_CLAUDE_TS_KEY);
    if (atMs === null) return null;

    let reqKey =
      readAsciiStringKey(buf, endStart, buf.length, BUF_CLAUDE_REQ_KEY) ??
      readAsciiStringKey(buf, 0, headEnd, BUF_CLAUDE_REQ_KEY);
    if (!reqKey) {
      const msgIdx = findBufInRange(buf, BUF_CLAUDE_MESSAGE_OBJ, 0, headEnd);
      if (msgIdx !== -1) {
        const msgClose = buf.indexOf(0x7d, msgIdx + BUF_CLAUDE_MESSAGE_OBJ.length);
        const searchEnd = msgClose !== -1 && msgClose < headEnd ? msgClose : headEnd;
        reqKey = readAsciiStringKey(buf, msgIdx + BUF_CLAUDE_MESSAGE_OBJ.length, searchEnd, BUF_CLAUDE_ID_KEY);
      }
    }
    return { kind: "call", reqKey, atMs, cached: usage.read, total };
  }

  if (
    findBufInRange(buf, BUF_CLAUDE_TYPE_USER, 0, headEnd) !== -1 &&
    !buf.includes(BUF_CLAUDE_IS_META_TRUE) &&
    !buf.includes(BUF_CLAUDE_TOOL_RESULT)
  ) {
    if (
      findBufInRange(buf, BUF_CLAUDE_CONTENT_ARR_TEXT, 0, headEnd) !== -1 ||
      findBufInRange(buf, BUF_CLAUDE_CONTENT_ARR_IMG, 0, headEnd) !== -1
    ) {
      return { kind: "boundary" };
    }
    const strIdx = findBufInRange(buf, BUF_CLAUDE_CONTENT_STR, 0, headEnd);
    if (strIdx !== -1) {
      const valStart = strIdx + BUF_CLAUDE_CONTENT_STR.length;
      const scanEnd = Math.min(buf.length, valStart + 64);
      for (let i = valStart; i < scanEnd; i += 1) {
        const ch = buf[i]!;
        if (ch === 0x22 || ch === 0x5c) break;
        if (ch !== 0x20 && ch !== 0x09) {
          return { kind: "boundary" };
        }
      }
    }
  }
  return null;
}
const MAX_EXACT_TURNS_PER_FILE = 64;
const BUCKET_STRIDE = 7;
export const MAX_SUMMARY_CACHE_FILES = 512;
export const MAX_SUMMARY_CACHE_BYTES = 2 * 1024 * 1024;
export const MAX_CODEX_PATH_CACHE = 512;
const SAFE_SESSION_ID_PATTERN = /^[a-zA-Z0-9._-]+$/;

interface CachedFileSummary {
  stamp: string;
  mtimeMs: number;
  engine: EngineKind;
  // Packed Float64Array with BUCKET_STRIDE=7 slots per bucket:
  // [atMs, entryCachedTokens, entryTotalTokens, allCachedTokens, allTotalTokens, callCount, turnCount]
  data: Float64Array;
}

const codexPathCache = new Map<string, string>();
const piPathCache = new Map<string, string>();
const transcriptSummaryCache = new Map<string, CachedFileSummary>();
const tailStatusCache = new Map<string, { stamp: string; parsed: ParsedTurnCache | null }>();
let summaryCacheBytes = 0;
let scanQueueTail: Promise<unknown> = Promise.resolve();

function getTailStatusCache(
  filePath: string,
  stamp: string,
): { hit: true; parsed: ParsedTurnCache | null } | { hit: false } {
  const cached = tailStatusCache.get(filePath);
  if (!cached || cached.stamp !== stamp) return { hit: false };
  tailStatusCache.delete(filePath);
  tailStatusCache.set(filePath, cached);
  return { hit: true, parsed: cached.parsed };
}

function setTailStatusCache(filePath: string, stamp: string, parsed: ParsedTurnCache | null): void {
  if (tailStatusCache.has(filePath)) {
    tailStatusCache.delete(filePath);
  }
  tailStatusCache.set(filePath, { stamp, parsed });
  while (tailStatusCache.size > MAX_TAIL_STATUS_CACHE) {
    const oldest = tailStatusCache.keys().next().value;
    if (oldest === undefined) break;
    tailStatusCache.delete(oldest);
  }
}

function setCodexPathCache(key: string, fullPath: string): void {
  if (codexPathCache.has(key)) {
    codexPathCache.delete(key);
  }
  codexPathCache.set(key, fullPath);
  while (codexPathCache.size > MAX_CODEX_PATH_CACHE) {
    const oldest = codexPathCache.keys().next().value;
    if (oldest === undefined) break;
    codexPathCache.delete(oldest);
  }
}

function setPiPathCache(key: string, fullPath: string): void {
  if (piPathCache.has(key)) {
    piPathCache.delete(key);
  }
  piPathCache.set(key, fullPath);
  while (piPathCache.size > MAX_CODEX_PATH_CACHE) {
    const oldest = piPathCache.keys().next().value;
    if (oldest === undefined) break;
    piPathCache.delete(oldest);
  }
}

function getSummaryCache(filePath: string, stamp: string): CachedFileSummary | null {
  const cached = transcriptSummaryCache.get(filePath);
  if (!cached || cached.stamp !== stamp) return null;
  transcriptSummaryCache.delete(filePath);
  transcriptSummaryCache.set(filePath, cached);
  return cached;
}

function deleteSummaryCache(filePath: string): void {
  const existing = transcriptSummaryCache.get(filePath);
  if (!existing) return;
  summaryCacheBytes -= existing.data.byteLength;
  transcriptSummaryCache.delete(filePath);
}

function putSummaryCache(filePath: string, entry: CachedFileSummary): void {
  deleteSummaryCache(filePath);
  if (entry.data.byteLength > MAX_SUMMARY_CACHE_BYTES) return;
  transcriptSummaryCache.set(filePath, entry);
  summaryCacheBytes += entry.data.byteLength;
  while (
    transcriptSummaryCache.size > MAX_SUMMARY_CACHE_FILES ||
    summaryCacheBytes > MAX_SUMMARY_CACHE_BYTES
  ) {
    const oldestKey = transcriptSummaryCache.keys().next().value;
    if (oldestKey === undefined) break;
    deleteSummaryCache(oldestKey);
  }
}

export function clearTelemetryCaches(): void {
  transcriptSummaryCache.clear();
  tailStatusCache.clear();
  summaryCacheBytes = 0;
  codexPathCache.clear();
  piPathCache.clear();
}

export function getTelemetryCacheStats(): TelemetryCacheStats {
  let bucketCount = 0;
  for (const entry of transcriptSummaryCache.values()) {
    bucketCount += entry.data.length / BUCKET_STRIDE;
  }
  return {
    fileCount: transcriptSummaryCache.size,
    bucketCount,
    totalBytes: summaryCacheBytes,
    codexPathCount: codexPathCache.size,
  };
}

export async function runWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  const workerCount = Math.max(1, Math.min(concurrency, items.length));
  let cursor = 0;
  const runWorker = async () => {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      results[index] = await worker(items[index]!, index);
    }
  };
  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  return results;
}

function parseIsoMs(value?: string | null): number | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function asRecord(value: unknown): Readonly<Record<string, unknown>> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : null;
}

function toNonNegativeNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function ratioPercent(cached: number, total: number): number | null {
  if (!(total > 0)) return null;
  return Math.min(100, Math.max(0, Math.round((cached / total) * 100)));
}

function extractPluginWrappedSessionId(raw?: string | null): string | null {
  if (!raw) return null;
  if (raw.startsWith("plugin:")) {
    try {
      const parsed = asRecord(JSON.parse(raw.slice("plugin:".length)));
      const data = asRecord(parsed?.data);
      const id = data?.sessionId;
      if (typeof id === "string" && SAFE_SESSION_ID_PATTERN.test(id)) {
        return id;
      }
    } catch {
      return null;
    }
  }
  return SAFE_SESSION_ID_PATTERN.test(raw) ? raw : null;
}

export function extractAntigravitySessionId(snap: CacheSnapshotLike): string | null {
  const providerMeta = asRecord(snap.persistence?.metadata?.pluginProviderPersistence);
  const data = asRecord(providerMeta?.data);
  if (typeof data?.sessionId === "string" && SAFE_SESSION_ID_PATTERN.test(data.sessionId)) {
    return data.sessionId;
  }
  return (
    extractPluginWrappedSessionId(snap.persistence?.sessionId) ??
    extractPluginWrappedSessionId(snap.runtimeInfo?.sessionId)
  );
}

export function extractClaudeSessionId(snap: CacheSnapshotLike): string | null {
  const candidate = snap.persistence?.sessionId ?? snap.runtimeInfo?.sessionId ?? null;
  return candidate && SAFE_SESSION_ID_PATTERN.test(candidate) ? candidate : null;
}

export function extractCodexSessionId(snap: CacheSnapshotLike): string | null {
  const metaThread = snap.persistence?.metadata?.threadId;
  const candidate =
    snap.persistence?.sessionId ??
    snap.runtimeInfo?.sessionId ??
    (typeof metaThread === "string" ? metaThread : null);
  return candidate && SAFE_SESSION_ID_PATTERN.test(candidate) ? candidate : null;
}

export function encodeClaudeProjectDir(cwd: string): string {
  return cwd.replace(/[^a-zA-Z0-9]/g, "-");
}

export function encodePiProjectDir(cwd: string): string {
  return `--${cwd.replace(/^[/\\]+/, "").replace(/[/\\:]/g, "-")}--`;
}

export function extractPiSessionRef(snap: CacheSnapshotLike): string | null {
  const nativeHandle = snap.persistence?.nativeHandle;
  if (typeof nativeHandle === "string") {
    const trimmedHandle = nativeHandle.trim();
    if (trimmedHandle.endsWith(".jsonl") && path.isAbsolute(trimmedHandle)) {
      return trimmedHandle;
    }
  }
  const candidate = snap.persistence?.sessionId ?? snap.runtimeInfo?.sessionId ?? null;
  if (!candidate || typeof candidate !== "string") return null;
  const trimmed = candidate.trim();
  if (!trimmed) return null;
  if (trimmed.endsWith(".jsonl") && path.isAbsolute(trimmed)) {
    return trimmed;
  }
  return SAFE_SESSION_ID_PATTERN.test(trimmed) ? trimmed : null;
}

export function computeUsageHitPercent(
  usage?: CacheSnapshotLike["lastUsage"],
  sessionMetrics?: CacheSnapshotLike["sessionMetrics"],
  provider?: string,
): number | null {
  const cached = toNonNegativeNumber(usage?.cachedInputTokens);
  const input = toNonNegativeNumber(usage?.inputTokens);
  const engine = provider ? normalizeEngine(provider) : null;
  if (cached !== null && input !== null) {
    if (engine === "codex") {
      if (input > 0 && cached <= input) {
        return ratioPercent(cached, input);
      }
    } else if (cached + input > 0) {
      return ratioPercent(cached, cached + input);
    }
  }
  if (sessionMetrics) {
    const cacheMetric = sessionMetrics.find((item) => /^cache/i.test(item.label.trim()));
    const match = cacheMetric?.value.match(/(\d+)\s*%/);
    if (match) {
      const pct = Number.parseInt(match[1], 10);
      if (Number.isFinite(pct) && pct >= 0 && pct <= 100) {
        return pct;
      }
    }
  }
  return null;
}

function summarizeCalls(
  calls: readonly { atMs: number | null; cached: number; total: number }[],
): {
  lastCallAtMs: number | null;
  hitPercent: number | null;
  turnHitPercent: number | null;
  turnCallCount: number;
} {
  const first = calls[0]!;
  const last = calls[calls.length - 1]!;
  let allCached = 0;
  let allTotal = 0;
  for (const call of calls) {
    allCached += call.cached;
    allTotal += call.total;
  }
  return {
    lastCallAtMs: last.atMs,
    hitPercent: ratioPercent(first.cached, first.total),
    turnHitPercent: ratioPercent(allCached, allTotal),
    turnCallCount: calls.length,
  };
}

export function parseAntigravityTranscriptTail(tailText: string): ParsedTurnCache | null {
  const lines = tailText.split("\n");
  const reversedCalls: { atMs: number | null; cached: number; total: number }[] = [];
  let latestCompactBoundary: ParsedTurnCache["latestCompactBoundary"] = null;

  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]?.trim();
    if (!line || !line.startsWith("{")) continue;
    if (
      !line.includes('"PLANNER_RESPONSE"') &&
      !line.includes('"USER_INPUT"') &&
      !line.includes('"CHECKPOINT"')
    ) {
      continue;
    }
    let parsed: Readonly<Record<string, unknown>> | null;
    try {
      parsed = asRecord(JSON.parse(line));
    } catch {
      continue;
    }
    if (!parsed) continue;
    if (parsed.type === "CHECKPOINT") {
      if (!latestCompactBoundary && (typeof parsed.status !== "string" || parsed.status === "DONE")) {
        const inp = toNonNegativeNumber(parsed.input_tokens);
        const cr = toNonNegativeNumber(parsed.cache_read_tokens);
        const pre = inp !== null || cr !== null ? (inp ?? 0) + (cr ?? 0) : null;
        latestCompactBoundary = {
          atMs: parseIsoMs(typeof parsed.created_at === "string" ? parsed.created_at : null),
          preTokens: pre,
          postTokens: toNonNegativeNumber(parsed.output_tokens),
        };
      }
      continue;
    }
    if (parsed.type === "USER_INPUT") {
      if (reversedCalls.length > 0) break;
      continue;
    }
    if (parsed.type !== "PLANNER_RESPONSE") continue;
    if (typeof parsed.status === "string" && parsed.status !== "DONE") continue;
    const input = toNonNegativeNumber(parsed.input_tokens);
    const cacheRead = toNonNegativeNumber(parsed.cache_read_tokens);
    if (input === null || cacheRead === null || input + cacheRead <= 0) continue;
    const atMs = parseIsoMs(typeof parsed.created_at === "string" ? parsed.created_at : null);
    reversedCalls.push({ atMs, cached: cacheRead, total: input + cacheRead });
  }

  if (reversedCalls.length === 0) {
    return latestCompactBoundary
      ? {
          lastCallAtMs: latestCompactBoundary.atMs,
          hitPercent: null,
          turnHitPercent: null,
          turnCallCount: 0,
          latestCompactBoundary,
        }
      : null;
  }
  const calls = reversedCalls.reverse();
  return {
    ...summarizeCalls(calls),
    latestCompactBoundary,
  };
}

function isClaudeUserTurnBoundary(parsed: Readonly<Record<string, unknown>>): boolean {
  if (parsed.type !== "user" || parsed.isMeta === true || parsed.isSidechain === true) return false;
  const message = asRecord(parsed.message);
  if (!message) return false;
  const content = message.content;
  if (typeof content === "string") {
    return content.trim().length > 0;
  }
  if (Array.isArray(content)) {
    return content.some((block) => {
      const rec = asRecord(block);
      return rec !== null && rec.type !== "tool_result";
    });
  }
  return false;
}

function readClaudeTtlMinutes(usage: Readonly<Record<string, unknown>>): number | null {
  const creation = asRecord(usage.cache_creation);
  const eph1h = toNonNegativeNumber(creation?.ephemeral_1h_input_tokens) ?? 0;
  const eph5m = toNonNegativeNumber(creation?.ephemeral_5m_input_tokens) ?? 0;
  if (eph1h > 0) return 60;
  if (eph5m > 0) return 5;
  return null;
}

export function parseClaudeTranscriptTail(tailText: string): ParsedTurnCache | null {
  const lines = tailText.split("\n");
  const reversedCalls: { atMs: number | null; cached: number; total: number }[] = [];
  const seenRequestKeys = new Set<string>();
  let collectingTurn = true;
  let ttlMinutes: number | null = null;
  let latestCompactBoundary: ParsedTurnCache["latestCompactBoundary"] = null;

  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]?.trim();
    if (!line || !line.startsWith("{")) continue;
    if (
      !line.includes('"usage"') &&
      !line.includes('"compact_boundary"') &&
      !(line.includes('"user"') && line.includes('"message"'))
    ) {
      continue;
    }
    let parsed: Readonly<Record<string, unknown>> | null;
    try {
      parsed = asRecord(JSON.parse(line));
    } catch {
      continue;
    }
    if (!parsed || parsed.isSidechain === true) continue;

    if (parsed.type === "system" && parsed.subtype === "compact_boundary") {
      if (!latestCompactBoundary) {
        const meta = asRecord(parsed.compactMetadata);
        latestCompactBoundary = {
          atMs: parseIsoMs(typeof parsed.timestamp === "string" ? parsed.timestamp : null),
          preTokens: toNonNegativeNumber(meta?.preTokens),
          postTokens: toNonNegativeNumber(meta?.postTokens),
        };
      }
      if (reversedCalls.length > 0) {
        collectingTurn = false;
      }
      if (!collectingTurn && ttlMinutes !== null && latestCompactBoundary !== null) break;
      continue;
    }

    if (collectingTurn && isClaudeUserTurnBoundary(parsed)) {
      if (reversedCalls.length > 0) {
        collectingTurn = false;
        if (ttlMinutes !== null && latestCompactBoundary !== null) break;
      }
      continue;
    }

    if (parsed.isApiErrorMessage === true) continue;
    const message = asRecord(parsed.message);
    if (!message || message.model === "<synthetic>") continue;
    const usage = asRecord(message.usage);
    if (!usage) continue;

    if (ttlMinutes === null) {
      ttlMinutes = readClaudeTtlMinutes(usage);
    }

    if (collectingTurn) {
      const read = toNonNegativeNumber(usage.cache_read_input_tokens) ?? 0;
      const create = toNonNegativeNumber(usage.cache_creation_input_tokens) ?? 0;
      const input = toNonNegativeNumber(usage.input_tokens) ?? 0;
      const total = read + create + input;
      if (total > 0) {
        const reqKey =
          typeof parsed.requestId === "string"
            ? parsed.requestId
            : typeof message.id === "string"
              ? message.id
              : null;
        if (!reqKey || !seenRequestKeys.has(reqKey)) {
          if (reqKey) seenRequestKeys.add(reqKey);
          const atMs = parseIsoMs(typeof parsed.timestamp === "string" ? parsed.timestamp : null);
          reversedCalls.push({ atMs, cached: read, total });
        }
      }
    } else if (ttlMinutes !== null && latestCompactBoundary !== null) {
      break;
    }
  }

  if (reversedCalls.length === 0 && ttlMinutes === null && !latestCompactBoundary) {
    return null;
  }
  if (reversedCalls.length === 0) {
    return {
      lastCallAtMs: latestCompactBoundary?.atMs ?? null,
      hitPercent: null,
      turnHitPercent: null,
      turnCallCount: 0,
      ttlMinutes,
      latestCompactBoundary,
    };
  }
  const calls = reversedCalls.reverse();
  return {
    ...summarizeCalls(calls),
    ttlMinutes,
    latestCompactBoundary,
  };
}

export function parseCodexTranscriptTail(tailText: string): ParsedTurnCache | null {
  const lines = tailText.split("\n");
  const reversedCalls: { atMs: number | null; cached: number; total: number }[] = [];
  let lastSeenTotalInput: number | null = null;

  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]?.trim();
    if (!line || !line.startsWith("{")) continue;
    if (
      !line.includes('"token_count"') &&
      !line.includes('"task_started"') &&
      !line.includes('"user_message"')
    ) {
      continue;
    }
    let parsed: Readonly<Record<string, unknown>> | null;
    try {
      parsed = asRecord(JSON.parse(line));
    } catch {
      continue;
    }
    if (!parsed || parsed.type !== "event_msg") continue;
    const payload = asRecord(parsed.payload);
    if (!payload) continue;
    if (payload.type === "task_started" || payload.type === "user_message") {
      if (reversedCalls.length > 0) break;
      continue;
    }
    if (payload.type !== "token_count") continue;
    const info = asRecord(payload.info);
    const lastUsage = asRecord(info?.last_token_usage);
    const totalUsage = asRecord(info?.total_token_usage);
    const input = toNonNegativeNumber(lastUsage?.input_tokens);
    const cached = toNonNegativeNumber(lastUsage?.cached_input_tokens);
    if (input === null || input <= 0 || cached === null) continue;
    const cumulativeInput = toNonNegativeNumber(totalUsage?.input_tokens);
    if (cumulativeInput !== null && cumulativeInput === lastSeenTotalInput) {
      continue;
    }
    lastSeenTotalInput = cumulativeInput;
    const atMs = parseIsoMs(typeof parsed.timestamp === "string" ? parsed.timestamp : null);
    reversedCalls.push({ atMs, cached: Math.min(cached, input), total: input });
  }

  if (reversedCalls.length === 0) return null;
  return summarizeCalls(reversedCalls.reverse());
}

function parsePiEntryTimestampMs(
  parsed: Readonly<Record<string, unknown>>,
  message?: Readonly<Record<string, unknown>> | null,
): number | null {
  const iso = parseIsoMs(typeof parsed.timestamp === "string" ? parsed.timestamp : null);
  if (iso !== null) return iso;
  const rawNum = toNonNegativeNumber(message?.timestamp);
  return rawNum !== null && rawNum > 0 ? rawNum : null;
}

export function parsePiTranscriptTail(tailText: string): ParsedTurnCache | null {
  const lines = tailText.split("\n");
  const reversedCalls: { atMs: number | null; cached: number; total: number }[] = [];
  let latestCompactBoundary: ParsedTurnCache["latestCompactBoundary"] = null;

  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]?.trim();
    if (!line || !line.startsWith("{")) continue;
    if (!line.includes('"message"') && !line.includes('"compaction"')) continue;
    let parsed: Readonly<Record<string, unknown>> | null;
    try {
      parsed = asRecord(JSON.parse(line));
    } catch {
      continue;
    }
    if (!parsed) continue;
    if (parsed.type === "compaction") {
      if (!latestCompactBoundary) {
        latestCompactBoundary = {
          atMs: parsePiEntryTimestampMs(parsed),
          preTokens: toNonNegativeNumber(parsed.tokensBefore),
          postTokens: null,
        };
      }
      if (reversedCalls.length > 0) break;
      continue;
    }
    if (parsed.type !== "message") continue;
    const message = asRecord(parsed.message);
    if (!message) continue;
    if (message.role === "user") {
      if (reversedCalls.length > 0) break;
      continue;
    }
    if (message.role !== "assistant") continue;
    const usage = asRecord(message.usage);
    if (!usage) continue;
    const input = toNonNegativeNumber(usage.input) ?? 0;
    const cacheRead = toNonNegativeNumber(usage.cacheRead) ?? 0;
    const cacheWrite = toNonNegativeNumber(usage.cacheWrite) ?? 0;
    const total = input + cacheRead + cacheWrite;
    if (total <= 0) continue;
    const atMs = parsePiEntryTimestampMs(parsed, message);
    reversedCalls.push({ atMs, cached: cacheRead, total });
  }

  if (reversedCalls.length === 0 && !latestCompactBoundary) return null;
  if (reversedCalls.length === 0) {
    return {
      lastCallAtMs: latestCompactBoundary?.atMs ?? null,
      hitPercent: null,
      turnHitPercent: null,
      turnCallCount: 0,
      latestCompactBoundary,
    };
  }
  return {
    ...summarizeCalls(reversedCalls.reverse()),
    latestCompactBoundary,
  };
}

function extractFilteredTailLines(buffer: Buffer, engine: EngineKind): string {
  const lines: string[] = [];
  let pos = 0;
  while (pos < buffer.length) {
    const nl = buffer.indexOf(0x0a, pos);
    const end = nl === -1 ? buffer.length : nl;
    const len = end - pos;
    if (len > 0 && len <= MAX_SCAN_LINE_BYTES) {
      if (mayMatchEngineBufferRange(engine, buffer, pos, end, true)) {
        lines.push(buffer.toString("utf8", pos, end));
      }
    }
    if (nl === -1) break;
    pos = nl + 1;
  }
  return lines.join("\n");
}

function parseTailForEngine(engine: EngineKind, tailText: string): ParsedTurnCache | null {
  switch (engine) {
    case "antigravity":
      return parseAntigravityTranscriptTail(tailText);
    case "claude":
      return parseClaudeTranscriptTail(tailText);
    case "codex":
      return parseCodexTranscriptTail(tailText);
    case "omp":
    case "pi":
      return parsePiTranscriptTail(tailText);
  }
}

async function readCachedTailStatus(
  filePath: string,
  engine: EngineKind,
): Promise<ParsedTurnCache | null> {
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    handle = await open(filePath, "r");
    const stats = await handle.stat();
    if (stats.size <= 0) return null;

    const stamp = `${stats.size}:${Math.floor(stats.mtimeMs)}`;
    const cached = getTailStatusCache(filePath, stamp);
    if (cached.hit) return cached.parsed;

    const readWindow = async (maxBytes: number): Promise<ParsedTurnCache | null> => {
      const length = Math.min(stats.size, maxBytes);
      const start = stats.size - length;
      const buffer = Buffer.allocUnsafe(length);
      const { bytesRead } = await handle!.read(buffer, 0, length, start);
      const filtered = extractFilteredTailLines(buffer.subarray(0, bytesRead), engine);
      return filtered ? parseTailForEngine(engine, filtered) : null;
    };

    let parsed = await readWindow(INITIAL_TAIL_READ_BYTES);
    const needsLargerWindow =
      stats.size > INITIAL_TAIL_READ_BYTES &&
      (parsed === null ||
        parsed.hitPercent === null ||
        (engine === "claude" && parsed.ttlMinutes === null));
    if (needsLargerWindow) {
      parsed = await readWindow(TAIL_READ_BYTES);
    }

    setTailStatusCache(filePath, stamp, parsed);
    return parsed;
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

async function streamTranscriptLines(
  filePath: string,
  engine: EngineKind,
  scratch: StreamScratch,
  onBuffer: (view: Buffer) => void,
  maxBytes = MAX_SCAN_FILE_BYTES,
): Promise<boolean> {
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    handle = await open(filePath, "r");
    const stats = await handle.stat();
    if (stats.size <= 0) return true;

    const length = Math.min(stats.size, maxBytes);
    let offset = stats.size - length;
    const endOffset = stats.size;
    let skipFirstPartialLine = offset > 0;
    let skippingOversized = false;
    let lineBytes = 0;

    const { chunk, line } = scratch;
    while (offset < endOffset) {
      const toRead = Math.min(STREAM_CHUNK_BYTES, endOffset - offset);
      const { bytesRead } = await handle.read(chunk, 0, toRead, offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;

      const slice = chunk.subarray(0, bytesRead);
      let pos = 0;
      while (pos < bytesRead) {
        const nl = slice.indexOf(0x0a, pos);
        if (nl === -1) {
          if (!skipFirstPartialLine && !skippingOversized) {
            const sliceLen = bytesRead - pos;
            if (lineBytes + sliceLen > MAX_SCAN_LINE_BYTES) {
              lineBytes = 0;
              skippingOversized = true;
            } else {
              slice.copy(line, lineBytes, pos, bytesRead);
              lineBytes += sliceLen;
            }
          }
          break;
        }

        if (skipFirstPartialLine) {
          skipFirstPartialLine = false;
          pos = nl + 1;
          continue;
        }
        if (skippingOversized) {
          skippingOversized = false;
          pos = nl + 1;
          continue;
        }

        const segLen = nl - pos;
        if (lineBytes === 0) {
          if (
            segLen > 0 &&
            segLen <= MAX_SCAN_LINE_BYTES &&
            mayMatchEngineBufferRange(engine, slice, pos, nl)
          ) {
            onBuffer(slice.subarray(pos, nl));
          }
        } else if (lineBytes + segLen <= MAX_SCAN_LINE_BYTES) {
          if (segLen > 0) {
            slice.copy(line, lineBytes, pos, nl);
            lineBytes += segLen;
          }
          const finalLen = lineBytes;
          lineBytes = 0;
          if (mayMatchEngineBufferRange(engine, line, 0, finalLen)) {
            onBuffer(line.subarray(0, finalLen));
          }
        } else {
          lineBytes = 0;
        }
        pos = nl + 1;
      }
    }

    if (
      !skipFirstPartialLine &&
      !skippingOversized &&
      lineBytes > 0 &&
      mayMatchEngineBufferRange(engine, line, 0, lineBytes)
    ) {
      onBuffer(line.subarray(0, lineBytes));
    }
    return true;
  } catch {
    return false;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

export async function findCodexTranscriptPath(
  sessionId: string,
  homeDir = os.homedir(),
): Promise<string | null> {
  const cacheKey = `${homeDir}:${sessionId}`;
  const cachedPath = codexPathCache.get(cacheKey);
  if (cachedPath) {
    try {
      await stat(cachedPath);
      return cachedPath;
    } catch {
      codexPathCache.delete(cacheKey);
    }
  }

  const root = path.join(homeDir, ".codex", "sessions");
  const suffix = `-${sessionId}.jsonl`;
  try {
    const years = (await readdir(root)).sort().reverse();
    for (const year of years) {
      const yearDir = path.join(root, year);
      let months: string[];
      try {
        months = (await readdir(yearDir)).sort().reverse();
      } catch {
        continue;
      }
      for (const month of months) {
        const monthDir = path.join(yearDir, month);
        let days: string[];
        try {
          days = (await readdir(monthDir)).sort().reverse();
        } catch {
          continue;
        }
        for (const day of days) {
          const dayDir = path.join(monthDir, day);
          let files: string[];
          try {
            files = await readdir(dayDir);
          } catch {
            continue;
          }
          const match = files.find((name) => name.endsWith(suffix));
          if (match) {
            const fullPath = path.join(dayDir, match);
            setCodexPathCache(cacheKey, fullPath);
            return fullPath;
          }
        }
      }
    }
  } catch {
    return null;
  }
  return null;
}

async function findPiFamilyTranscriptPath(
  engine: "pi" | "omp",
  sessionRef: string,
  cwd?: string | null,
  homeDir = os.homedir(),
): Promise<string | null> {
  const dotDir = engine === "omp" ? ".omp" : ".pi";
  const sessionsRoot = path.join(homeDir, dotDir, "agent", "sessions");
  if (sessionRef.endsWith(".jsonl") && path.isAbsolute(sessionRef)) {
    const resolved = path.resolve(sessionRef);
    const rootPrefix = `${path.resolve(sessionsRoot)}${path.sep}`;
    if (resolved.startsWith(rootPrefix)) {
      try {
        await stat(resolved);
        return resolved;
      } catch {
        return null;
      }
    }
    return null;
  }

  const cacheKey = `${engine}:${homeDir}:${sessionRef}`;
  const cachedPath = piPathCache.get(cacheKey);
  if (cachedPath) {
    try {
      await stat(cachedPath);
      return cachedPath;
    } catch {
      piPathCache.delete(cacheKey);
    }
  }

  const matchesSession = (name: string) =>
    name.endsWith(`_${sessionRef}.jsonl`) || name === `${sessionRef}.jsonl`;

  if (cwd) {
    const directDir = path.join(sessionsRoot, encodePiProjectDir(cwd));
    try {
      const files = await readdir(directDir);
      const match = files.find(matchesSession);
      if (match) {
        const fullPath = path.join(directDir, match);
        setPiPathCache(cacheKey, fullPath);
        return fullPath;
      }
    } catch {
    }
  }

  try {
    const dirs = await readdir(sessionsRoot);
    for (const dir of dirs) {
      const subDir = path.join(sessionsRoot, dir);
      let files: string[];
      try {
        files = await readdir(subDir);
      } catch {
        continue;
      }
      const match = files.find(matchesSession);
      if (match) {
        const fullPath = path.join(subDir, match);
        setPiPathCache(cacheKey, fullPath);
        return fullPath;
      }
    }
  } catch {
    return null;
  }
  return null;
}

export async function findPiTranscriptPath(
  sessionRef: string,
  cwd?: string | null,
  homeDir = os.homedir(),
): Promise<string | null> {
  return findPiFamilyTranscriptPath("pi", sessionRef, cwd, homeDir);
}

export async function findOmpTranscriptPath(
  sessionRef: string,
  cwd?: string | null,
  homeDir = os.homedir(),
): Promise<string | null> {
  return findPiFamilyTranscriptPath("omp", sessionRef, cwd, homeDir);
}

export async function observeSessionCacheStatus(
  snap: CacheSnapshotLike,
  options: { fallbackLastCallAtMs?: number | null; homeDir?: string } = {},
): Promise<{ cacheStatus: CacheStatus; latestCompactBoundary: ParsedTurnCache["latestCompactBoundary"] }> {
  const homeDir = options.homeDir ?? os.homedir();
  const engine = normalizeEngine(snap.provider);
  const fallbackHit = computeUsageHitPercent(snap.lastUsage, snap.sessionMetrics, snap.provider);
  const createdAtMs = parseIsoMs(snap.createdAt);
  const updatedAtMs = parseIsoMs(snap.updatedAt);
  const hasUsageEvidence =
    fallbackHit !== null ||
    (toNonNegativeNumber(snap.lastUsage?.contextWindowUsedTokens) ?? 0) > 0 ||
    (toNonNegativeNumber(snap.lastUsage?.inputTokens) ?? 0) > 0;
  const looksUnturned =
    !options.fallbackLastCallAtMs &&
    !parseIsoMs(snap.lastUserMessageAt) &&
    !hasUsageEvidence &&
    snap.status !== "closed" &&
    createdAtMs !== null &&
    (updatedAtMs === null || Math.abs(updatedAtMs - createdAtMs) <= 2_000);
  const fallbackAt =
    options.fallbackLastCallAtMs ??
    parseIsoMs(snap.lastUserMessageAt) ??
    (looksUnturned ? null : updatedAtMs);

  if (engine === "antigravity") {
    const sessionId = extractAntigravitySessionId(snap);
    if (sessionId) {
      const transcriptPath = path.join(
        homeDir,
        ".gemini",
        "antigravity-cli",
        "brain",
        sessionId,
        ".system_generated",
        "logs",
        "transcript.jsonl",
      );
      const parsed = await readCachedTailStatus(transcriptPath, "antigravity");
      if (parsed) {
        return {
          cacheStatus: {
            kind: "implicit",
            lastCallAtMs: parsed.lastCallAtMs ?? fallbackAt,
            hitPercent: parsed.hitPercent ?? fallbackHit,
            turnHitPercent: parsed.turnHitPercent ?? parsed.hitPercent ?? fallbackHit,
            turnCallCount: parsed.turnCallCount > 0 ? parsed.turnCallCount : null,
            ttlMinutes: null,
            expiresAtMs: null,
          },
          latestCompactBoundary: parsed.latestCompactBoundary ?? null,
        };
      }
    }
    return {
      cacheStatus: {
        kind: "implicit",
        lastCallAtMs: fallbackAt,
        hitPercent: fallbackHit,
        turnHitPercent: fallbackHit,
        turnCallCount: null,
        ttlMinutes: null,
        expiresAtMs: null,
      },
      latestCompactBoundary: null,
    };
  }

  if (engine === "claude") {
    const sessionId = extractClaudeSessionId(snap);
    if (sessionId && snap.cwd) {
      const transcriptPath = path.join(
        homeDir,
        ".claude",
        "projects",
        encodeClaudeProjectDir(snap.cwd),
        `${sessionId}.jsonl`,
      );
      const parsed = await readCachedTailStatus(transcriptPath, "claude");
      if (parsed) {
        const lastCallAtMs = parsed.lastCallAtMs ?? fallbackAt;
        const hitPercent = parsed.hitPercent ?? fallbackHit;
        const turnHitPercent = parsed.turnHitPercent ?? hitPercent;
        const ttlMinutes = parsed.ttlMinutes ?? null;
        if (ttlMinutes !== null && lastCallAtMs !== null) {
          return {
            cacheStatus: {
              kind: "ttl",
              lastCallAtMs,
              hitPercent,
              turnHitPercent,
              turnCallCount: parsed.turnCallCount > 0 ? parsed.turnCallCount : null,
              ttlMinutes,
              expiresAtMs: lastCallAtMs + ttlMinutes * 60_000,
            },
            latestCompactBoundary: parsed.latestCompactBoundary ?? null,
          };
        }
        return {
          cacheStatus: {
            kind: "unknown",
            lastCallAtMs,
            hitPercent,
            turnHitPercent,
            turnCallCount: parsed.turnCallCount > 0 ? parsed.turnCallCount : null,
            ttlMinutes,
            expiresAtMs: null,
          },
          latestCompactBoundary: parsed.latestCompactBoundary ?? null,
        };
      }
    }
    return {
      cacheStatus: {
        kind: "unknown",
        lastCallAtMs: fallbackAt,
        hitPercent: fallbackHit,
        turnHitPercent: fallbackHit,
        turnCallCount: null,
        ttlMinutes: null,
        expiresAtMs: null,
      },
      latestCompactBoundary: null,
    };
  }

  if (engine === "codex") {
    const sessionId = extractCodexSessionId(snap);
    if (sessionId) {
      const transcriptPath = await findCodexTranscriptPath(sessionId, homeDir);
      const parsed = transcriptPath ? await readCachedTailStatus(transcriptPath, "codex") : null;
      if (parsed) {
        return {
          cacheStatus: {
            kind: "implicit",
            lastCallAtMs: parsed.lastCallAtMs ?? fallbackAt,
            hitPercent: parsed.hitPercent ?? fallbackHit,
            turnHitPercent: parsed.turnHitPercent ?? parsed.hitPercent ?? fallbackHit,
            turnCallCount: parsed.turnCallCount > 0 ? parsed.turnCallCount : null,
            ttlMinutes: null,
            expiresAtMs: null,
          },
          latestCompactBoundary: null,
        };
      }
    }
  }

  if (engine === "pi" || engine === "omp") {
    const sessionRef = extractPiSessionRef(snap);
    if (sessionRef) {
      const transcriptPath = await findPiFamilyTranscriptPath(engine, sessionRef, snap.cwd, homeDir);
      const parsed = transcriptPath ? await readCachedTailStatus(transcriptPath, engine) : null;
      if (parsed) {
        return {
          cacheStatus: {
            kind: "implicit",
            lastCallAtMs: parsed.lastCallAtMs ?? fallbackAt,
            hitPercent: parsed.hitPercent ?? fallbackHit,
            turnHitPercent: parsed.turnHitPercent ?? parsed.hitPercent ?? fallbackHit,
            turnCallCount: parsed.turnCallCount > 0 ? parsed.turnCallCount : null,
            ttlMinutes: null,
            expiresAtMs: null,
          },
          latestCompactBoundary: parsed.latestCompactBoundary ?? null,
        };
      }
    }
  }

  return {
    cacheStatus: {
      kind: "implicit",
      lastCallAtMs: fallbackAt,
      hitPercent: fallbackHit,
      turnHitPercent: fallbackHit,
      turnCallCount: null,
      ttlMinutes: null,
      expiresAtMs: null,
    },
    latestCompactBoundary: null,
  };
}

interface StreamingTurnCollector {
  feedLine(raw: string): void;
  feedBuffer(view: Buffer): void;
  finish(): void;
}

function createAntigravityTurnCollector(
  onTurn: (turn: ScannedTurnSample) => void,
): StreamingTurnCollector {
  let current: { atMs: number; cached: number; total: number }[] = [];

  const flush = () => {
    if (current.length === 0) return;
    const first = current[0]!;
    const last = current[current.length - 1]!;
    let allCached = 0;
    let allTotal = 0;
    for (const item of current) {
      allCached += item.cached;
      allTotal += item.total;
    }
    onTurn({
      engine: "antigravity",
      atMs: last.atMs,
      entryCachedTokens: first.cached,
      entryTotalTokens: first.total,
      allCachedTokens: allCached,
      allTotalTokens: allTotal,
      callCount: current.length,
    });
    current = [];
  };

  const feedLine = (raw: string) => {
    const line = raw.trim();
    if (!line || !line.startsWith("{")) return;
    if (!line.includes('"PLANNER_RESPONSE"') && !line.includes('"USER_INPUT"')) return;
    let parsed: Readonly<Record<string, unknown>> | null;
    try {
      parsed = asRecord(JSON.parse(line));
    } catch {
      return;
    }
    if (!parsed) return;
    if (parsed.type === "USER_INPUT") {
      flush();
      return;
    }
    if (parsed.type !== "PLANNER_RESPONSE") return;
    if (typeof parsed.status === "string" && parsed.status !== "DONE") return;
    const input = toNonNegativeNumber(parsed.input_tokens);
    const cacheRead = toNonNegativeNumber(parsed.cache_read_tokens);
    const atMs = parseIsoMs(typeof parsed.created_at === "string" ? parsed.created_at : null);
    if (input === null || cacheRead === null || input + cacheRead <= 0 || atMs === null) return;
    current.push({ atMs, cached: cacheRead, total: input + cacheRead });
  };

  return {
    feedLine,
    feedBuffer(view: Buffer) {
      const fast = tryFastParseAntigravityBuffer(view);
      if (fast) {
        if (fast.kind === "user_input") {
          flush();
        } else if (fast.kind === "planner") {
          current.push({ atMs: fast.atMs, cached: fast.cached, total: fast.total });
        }
        return;
      }
      feedLine(view.toString("utf8"));
    },
    finish: flush,
  };
}

function createClaudeTurnCollector(
  onTurn: (turn: ScannedTurnSample) => void,
): StreamingTurnCollector {
  let current: { key: string | null; atMs: number; cached: number; total: number }[] = [];
  const currentByKey = new Map<string, number>();

  const flush = () => {
    if (current.length === 0) return;
    const first = current[0]!;
    const last = current[current.length - 1]!;
    let allCached = 0;
    let allTotal = 0;
    for (const item of current) {
      allCached += item.cached;
      allTotal += item.total;
    }
    onTurn({
      engine: "claude",
      atMs: last.atMs,
      entryCachedTokens: first.cached,
      entryTotalTokens: first.total,
      allCachedTokens: allCached,
      allTotalTokens: allTotal,
      callCount: current.length,
    });
    current = [];
    currentByKey.clear();
  };

  const recordCall = (reqKey: string | null, atMs: number, cached: number, total: number) => {
    if (reqKey && currentByKey.has(reqKey)) {
      const idx = currentByKey.get(reqKey)!;
      current[idx] = { key: reqKey, atMs, cached, total };
    } else {
      if (reqKey) currentByKey.set(reqKey, current.length);
      current.push({ key: reqKey, atMs, cached, total });
    }
  };

  const feedLine = (raw: string) => {
    const line = raw.trim();
    if (!line || !line.startsWith("{")) return;
    if (
      !line.includes('"usage"') &&
      !line.includes('"compact_boundary"') &&
      !(line.includes('"user"') && line.includes('"message"'))
    ) {
      return;
    }
    let parsed: Readonly<Record<string, unknown>> | null;
    try {
      parsed = asRecord(JSON.parse(line));
    } catch {
      return;
    }
    if (!parsed || parsed.isSidechain === true) return;
    if (
      isClaudeUserTurnBoundary(parsed) ||
      (parsed.type === "system" && parsed.subtype === "compact_boundary")
    ) {
      flush();
      return;
    }
    if (parsed.isApiErrorMessage === true) return;
    const message = asRecord(parsed.message);
    if (!message || message.model === "<synthetic>") return;
    const usage = asRecord(message.usage);
    if (!usage) return;
    const read = toNonNegativeNumber(usage.cache_read_input_tokens) ?? 0;
    const create = toNonNegativeNumber(usage.cache_creation_input_tokens) ?? 0;
    const input = toNonNegativeNumber(usage.input_tokens) ?? 0;
    const total = read + create + input;
    const atMs = parseIsoMs(typeof parsed.timestamp === "string" ? parsed.timestamp : null);
    if (total <= 0 || atMs === null) return;
    const reqKey =
      typeof parsed.requestId === "string"
        ? parsed.requestId
        : typeof message.id === "string"
          ? message.id
          : null;
    recordCall(reqKey, atMs, read, total);
  };

  return {
    feedLine,
    feedBuffer(view: Buffer) {
      const fast = tryFastParseClaudeBuffer(view);
      if (fast) {
        if (fast.kind === "boundary") {
          flush();
        } else if (fast.kind === "call") {
          recordCall(fast.reqKey, fast.atMs, fast.cached, fast.total);
        }
        return;
      }
      feedLine(view.toString("utf8"));
    },
    finish: flush,
  };
}

function createCodexTurnCollector(
  onTurn: (turn: ScannedTurnSample) => void,
): StreamingTurnCollector {
  let current: { atMs: number; cached: number; total: number }[] = [];
  let prevCumulativeInput: number | null = null;

  const flush = () => {
    if (current.length === 0) return;
    const first = current[0]!;
    const last = current[current.length - 1]!;
    let allCached = 0;
    let allTotal = 0;
    for (const item of current) {
      allCached += item.cached;
      allTotal += item.total;
    }
    onTurn({
      engine: "codex",
      atMs: last.atMs,
      entryCachedTokens: first.cached,
      entryTotalTokens: first.total,
      allCachedTokens: allCached,
      allTotalTokens: allTotal,
      callCount: current.length,
    });
    current = [];
  };

  const feedLine = (raw: string) => {
    const line = raw.trim();
    if (!line || !line.startsWith("{")) return;
    if (
      !line.includes('"token_count"') &&
      !line.includes('"task_started"') &&
      !line.includes('"user_message"')
    ) {
      return;
    }
    let parsed: Readonly<Record<string, unknown>> | null;
    try {
      parsed = asRecord(JSON.parse(line));
    } catch {
      return;
    }
    if (!parsed || parsed.type !== "event_msg") return;
    const payload = asRecord(parsed.payload);
    if (!payload) return;
    if (payload.type === "task_started" || payload.type === "user_message") {
      flush();
      return;
    }
    if (payload.type !== "token_count") return;
    const info = asRecord(payload.info);
    const lastUsage = asRecord(info?.last_token_usage);
    const totalUsage = asRecord(info?.total_token_usage);
    const input = toNonNegativeNumber(lastUsage?.input_tokens);
    const cached = toNonNegativeNumber(lastUsage?.cached_input_tokens);
    const atMs = parseIsoMs(typeof parsed.timestamp === "string" ? parsed.timestamp : null);
    if (input === null || input <= 0 || cached === null || atMs === null) return;
    const cumulativeInput = toNonNegativeNumber(totalUsage?.input_tokens);
    if (cumulativeInput !== null && cumulativeInput === prevCumulativeInput) {
      return;
    }
    prevCumulativeInput = cumulativeInput;
    current.push({ atMs, cached: Math.min(cached, input), total: input });
  };

  return {
    feedLine,
    feedBuffer(view: Buffer) {
      feedLine(view.toString("utf8"));
    },
    finish: flush,
  };
}

function createPiTurnCollector(
  onTurn: (turn: ScannedTurnSample) => void,
  engine: "pi" | "omp" = "pi",
): StreamingTurnCollector {
  let current: { atMs: number; cached: number; total: number }[] = [];

  const flush = () => {
    if (current.length === 0) return;
    const first = current[0]!;
    const last = current[current.length - 1]!;
    let allCached = 0;
    let allTotal = 0;
    for (const item of current) {
      allCached += item.cached;
      allTotal += item.total;
    }
    onTurn({
      engine,
      atMs: last.atMs,
      entryCachedTokens: first.cached,
      entryTotalTokens: first.total,
      allCachedTokens: allCached,
      allTotalTokens: allTotal,
      callCount: current.length,
    });
    current = [];
  };

  const feedLine = (raw: string) => {
    const line = raw.trim();
    if (!line || !line.startsWith("{")) return;
    if (!line.includes('"message"') && !line.includes('"compaction"')) return;
    let parsed: Readonly<Record<string, unknown>> | null;
    try {
      parsed = asRecord(JSON.parse(line));
    } catch {
      return;
    }
    if (!parsed) return;
    if (parsed.type === "compaction") {
      flush();
      return;
    }
    if (parsed.type !== "message") return;
    const message = asRecord(parsed.message);
    if (!message) return;
    if (message.role === "user") {
      flush();
      return;
    }
    if (message.role !== "assistant") return;
    const usage = asRecord(message.usage);
    if (!usage) return;
    const input = toNonNegativeNumber(usage.input) ?? 0;
    const cacheRead = toNonNegativeNumber(usage.cacheRead) ?? 0;
    const cacheWrite = toNonNegativeNumber(usage.cacheWrite) ?? 0;
    const total = input + cacheRead + cacheWrite;
    const atMs = parsePiEntryTimestampMs(parsed, message);
    if (total <= 0 || atMs === null) return;
    current.push({ atMs, cached: cacheRead, total });
  };

  return {
    feedLine,
    feedBuffer(view: Buffer) {
      feedLine(view.toString("utf8"));
    },
    finish: flush,
  };
}

function createTurnCollector(
  engine: EngineKind,
  onTurn: (turn: ScannedTurnSample) => void,
): StreamingTurnCollector {
  switch (engine) {
    case "antigravity":
      return createAntigravityTurnCollector(onTurn);
    case "claude":
      return createClaudeTurnCollector(onTurn);
    case "codex":
      return createCodexTurnCollector(onTurn);
    case "omp":
      return createPiTurnCollector(onTurn, "omp");
    case "pi":
      return createPiTurnCollector(onTurn, "pi");
  }
}

export function extractAntigravityTurns(content: string): ScannedTurnSample[] {
  const turns: ScannedTurnSample[] = [];
  const collector = createAntigravityTurnCollector((turn) => turns.push(turn));
  for (const raw of content.split("\n")) {
    collector.feedLine(raw);
  }
  collector.finish();
  return turns;
}

export function extractClaudeTurns(content: string): ScannedTurnSample[] {
  const turns: ScannedTurnSample[] = [];
  const collector = createClaudeTurnCollector((turn) => turns.push(turn));
  for (const raw of content.split("\n")) {
    collector.feedLine(raw);
  }
  collector.finish();
  return turns;
}

export function extractCodexTurns(content: string): ScannedTurnSample[] {
  const turns: ScannedTurnSample[] = [];
  const collector = createCodexTurnCollector((turn) => turns.push(turn));
  for (const raw of content.split("\n")) {
    collector.feedLine(raw);
  }
  collector.finish();
  return turns;
}

export function extractPiTurns(content: string): ScannedTurnSample[] {
  const turns: ScannedTurnSample[] = [];
  const collector = createPiTurnCollector((turn) => turns.push(turn), "pi");
  for (const raw of content.split("\n")) {
    collector.feedLine(raw);
  }
  collector.finish();
  return turns;
}

export function extractOmpTurns(content: string): ScannedTurnSample[] {
  const turns: ScannedTurnSample[] = [];
  const collector = createPiTurnCollector((turn) => turns.push(turn), "omp");
  for (const raw of content.split("\n")) {
    collector.feedLine(raw);
  }
  collector.finish();
  return turns;
}

function packCompactSummary(turns: readonly ScannedTurnSample[]): Float64Array {
  if (turns.length === 0) return new Float64Array(0);
  if (turns.length <= MAX_EXACT_TURNS_PER_FILE) {
    const data = new Float64Array(turns.length * BUCKET_STRIDE);
    for (let i = 0; i < turns.length; i += 1) {
      const turn = turns[i]!;
      const base = i * BUCKET_STRIDE;
      data[base] = turn.atMs;
      data[base + 1] = turn.entryCachedTokens;
      data[base + 2] = turn.entryTotalTokens;
      data[base + 3] = turn.allCachedTokens;
      data[base + 4] = turn.allTotalTokens;
      data[base + 5] = turn.callCount;
      data[base + 6] = turn.turnCount ?? 1;
    }
    return data;
  }

  // Merge long-lived transcripts into 5-minute buckets (aligns with every timezone midnight)
  // so high-turn logs stay tiny in cache while preserving daily and rolling-window fidelity.
  const buckets = new Map<
    number,
    {
      atMs: number;
      entryCachedTokens: number;
      entryTotalTokens: number;
      allCachedTokens: number;
      allTotalTokens: number;
      callCount: number;
      turnCount: number;
    }
  >();
  for (const turn of turns) {
    const slot = Math.floor(turn.atMs / COMPACT_BUCKET_MS);
    const existing = buckets.get(slot);
    if (existing) {
      if (turn.atMs > existing.atMs) existing.atMs = turn.atMs;
      existing.entryCachedTokens += turn.entryCachedTokens;
      existing.entryTotalTokens += turn.entryTotalTokens;
      existing.allCachedTokens += turn.allCachedTokens;
      existing.allTotalTokens += turn.allTotalTokens;
      existing.callCount += turn.callCount;
      existing.turnCount += turn.turnCount ?? 1;
    } else {
      buckets.set(slot, {
        atMs: turn.atMs,
        entryCachedTokens: turn.entryCachedTokens,
        entryTotalTokens: turn.entryTotalTokens,
        allCachedTokens: turn.allCachedTokens,
        allTotalTokens: turn.allTotalTokens,
        callCount: turn.callCount,
        turnCount: turn.turnCount ?? 1,
      });
    }
  }

  const data = new Float64Array(buckets.size * BUCKET_STRIDE);
  let idx = 0;
  for (const bucket of buckets.values()) {
    const base = idx * BUCKET_STRIDE;
    data[base] = bucket.atMs;
    data[base + 1] = bucket.entryCachedTokens;
    data[base + 2] = bucket.entryTotalTokens;
    data[base + 3] = bucket.allCachedTokens;
    data[base + 4] = bucket.allTotalTokens;
    data[base + 5] = bucket.callCount;
    data[base + 6] = bucket.turnCount;
    idx += 1;
  }
  return data;
}

function appendMatchingSamples(
  summary: CachedFileSummary,
  sinceMs: number,
  out: ScannedTurnSample[],
): void {
  const { data, engine } = summary;
  for (let base = 0; base < data.length; base += BUCKET_STRIDE) {
    const atMs = data[base]!;
    if (atMs < sinceMs) continue;
    out.push({
      engine,
      atMs,
      entryCachedTokens: data[base + 1]!,
      entryTotalTokens: data[base + 2]!,
      allCachedTokens: data[base + 3]!,
      allTotalTokens: data[base + 4]!,
      callCount: data[base + 5]!,
      turnCount: data[base + 6]!,
    });
  }
}

interface CandidateTranscriptFile {
  engine: EngineKind;
  filePath: string;
  size: number;
  mtimeMs: number;
}

async function listRecentAntigravityFiles(
  homeDir: string,
  sinceMs: number,
): Promise<CandidateTranscriptFile[]> {
  const brainDir = path.join(homeDir, ".gemini", "antigravity-cli", "brain");
  const candidates: CandidateTranscriptFile[] = [];
  try {
    const dirs = await readdir(brainDir);
    await Promise.all(
      dirs.map(async (dir) => {
        const filePath = path.join(brainDir, dir, ".system_generated", "logs", "transcript.jsonl");
        try {
          const info = await stat(filePath);
          if (info.isFile() && info.size > 0 && info.mtimeMs >= sinceMs) {
            candidates.push({
              engine: "antigravity",
              filePath,
              size: info.size,
              mtimeMs: info.mtimeMs,
            });
          }
        } catch {
          return;
        }
      }),
    );
  } catch {
    return [];
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return candidates.slice(0, MAX_SCAN_FILES_PER_ENGINE);
}

async function listRecentClaudeFiles(
  homeDir: string,
  sinceMs: number,
): Promise<CandidateTranscriptFile[]> {
  const projectsDir = path.join(homeDir, ".claude", "projects");
  const candidates: CandidateTranscriptFile[] = [];
  try {
    const projects = await readdir(projectsDir);
    await Promise.all(
      projects.map(async (proj) => {
        const projDir = path.join(projectsDir, proj);
        try {
          const files = await readdir(projDir);
          await Promise.all(
            files
              .filter((name) => name.endsWith(".jsonl"))
              .map(async (name) => {
                const filePath = path.join(projDir, name);
                try {
                  const info = await stat(filePath);
                  if (info.isFile() && info.size > 0 && info.mtimeMs >= sinceMs) {
                    candidates.push({
                      engine: "claude",
                      filePath,
                      size: info.size,
                      mtimeMs: info.mtimeMs,
                    });
                  }
                } catch {
                  return;
                }
              }),
          );
        } catch {
          return;
        }
      }),
    );
  } catch {
    return [];
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return candidates.slice(0, MAX_SCAN_FILES_PER_ENGINE);
}

async function listRecentCodexFiles(
  homeDir: string,
  sinceMs: number,
): Promise<CandidateTranscriptFile[]> {
  const root = path.join(homeDir, ".codex", "sessions");
  const candidates: CandidateTranscriptFile[] = [];
  try {
    const years = await readdir(root);
    for (const year of years) {
      const yearDir = path.join(root, year);
      let months: string[];
      try {
        months = await readdir(yearDir);
      } catch {
        continue;
      }
      for (const month of months) {
        const monthDir = path.join(yearDir, month);
        let days: string[];
        try {
          days = await readdir(monthDir);
        } catch {
          continue;
        }
        await Promise.all(
          days.map(async (day) => {
            const dayDir = path.join(monthDir, day);
            try {
              const files = await readdir(dayDir);
              await Promise.all(
                files
                  .filter((name) => name.endsWith(".jsonl"))
                  .map(async (name) => {
                    const filePath = path.join(dayDir, name);
                    try {
                      const info = await stat(filePath);
                      if (info.isFile() && info.size > 0 && info.mtimeMs >= sinceMs) {
                        candidates.push({
                          engine: "codex",
                          filePath,
                          size: info.size,
                          mtimeMs: info.mtimeMs,
                        });
                      }
                    } catch {
                      return;
                    }
                  }),
              );
            } catch {
              return;
            }
          }),
        );
      }
    }
  } catch {
    return [];
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return candidates.slice(0, MAX_SCAN_FILES_PER_ENGINE);
}

async function listRecentPiFamilyFiles(
  homeDir: string,
  sinceMs: number,
  engine: "pi" | "omp",
): Promise<CandidateTranscriptFile[]> {
  const dotDir = engine === "omp" ? ".omp" : ".pi";
  const sessionsDir = path.join(homeDir, dotDir, "agent", "sessions");
  const candidates: CandidateTranscriptFile[] = [];
  try {
    const dirs = await readdir(sessionsDir);
    await Promise.all(
      dirs.map(async (dir) => {
        const subDir = path.join(sessionsDir, dir);
        try {
          const files = await readdir(subDir);
          await Promise.all(
            files
              .filter((name) => name.endsWith(".jsonl"))
              .map(async (name) => {
                const filePath = path.join(subDir, name);
                try {
                  const info = await stat(filePath);
                  if (info.isFile() && info.size > 0 && info.mtimeMs >= sinceMs) {
                    candidates.push({
                      engine,
                      filePath,
                      size: info.size,
                      mtimeMs: info.mtimeMs,
                    });
                  }
                } catch {
                  return;
                }
              }),
          );
        } catch {
          return;
        }
      }),
    );
  } catch {
    return [];
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return candidates.slice(0, MAX_SCAN_FILES_PER_ENGINE);
}

async function readCachedFileSummary(
  candidate: CandidateTranscriptFile,
  getScratch: () => StreamScratch,
): Promise<CachedFileSummary | null> {
  const stamp = `${candidate.size}:${Math.floor(candidate.mtimeMs)}`;
  const cached = getSummaryCache(candidate.filePath, stamp);
  if (cached) return cached;

  const collected: ScannedTurnSample[] = [];
  const collector = createTurnCollector(candidate.engine, (turn) => collected.push(turn));
  const ok = await streamTranscriptLines(
    candidate.filePath,
    candidate.engine,
    getScratch(),
    (view) => collector.feedBuffer(view),
  );
  if (!ok) {
    deleteSummaryCache(candidate.filePath);
    return null;
  }
  collector.finish();

  const summary: CachedFileSummary = {
    stamp,
    mtimeMs: candidate.mtimeMs,
    engine: candidate.engine,
    data: packCompactSummary(collected),
  };
  putSummaryCache(candidate.filePath, summary);
  return summary;
}

export async function scanLocalTranscriptTurns(options: {
  homeDir?: string;
  sinceMs: number;
}): Promise<ScannedTurnSample[]> {
  const run = async (): Promise<ScannedTurnSample[]> => {
    const homeDir = options.homeDir ?? os.homedir();
    const [agyFiles, claudeFiles, codexFiles, ompFiles, piFiles] = await Promise.all([
      listRecentAntigravityFiles(homeDir, options.sinceMs),
      listRecentClaudeFiles(homeDir, options.sinceMs),
      listRecentCodexFiles(homeDir, options.sinceMs),
      listRecentPiFamilyFiles(homeDir, options.sinceMs, "omp"),
      listRecentPiFamilyFiles(homeDir, options.sinceMs, "pi"),
    ]);

    const allCandidates = [...agyFiles, ...claudeFiles, ...codexFiles, ...ompFiles, ...piFiles];
    let scratch: StreamScratch | null = null;
    const getScratch = () => {
      scratch ??= createStreamScratch();
      return scratch;
    };
    const results: ScannedTurnSample[] = [];
    await runWithConcurrency(allCandidates, SCAN_CONCURRENCY, async (candidate) => {
      const summary = await readCachedFileSummary(candidate, getScratch);
      if (summary) {
        appendMatchingSamples(summary, options.sinceMs, results);
      }
    });
    return results;
  };

  // Serialize scans so concurrent 7d/30d/all requests reuse warmed summaries instead of duplicating I/O and scratch buffers.
  const next = scanQueueTail.then(run, run);
  scanQueueTail = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}
