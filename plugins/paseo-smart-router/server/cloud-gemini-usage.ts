import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, realpath, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import {
  botDisplayName,
  botGroupKey,
  identifyBot,
  isHiddenHelperAgent,
  isLiveBotChat,
  residentBot,
} from "../shared/bot-identity";
import { isManagerTurnExecuting } from "../shared/quota-rebound";
import type { CloudGeminiPolicyConfig, SmartRouterConfig } from "../shared/settings";
import { expandHomePath, readRegularNonSymlinkFileDetailed } from "./isolated-home-guard";
import { resolvePluginDataDir } from "./paths";

type Paseo = PluginHandlerContext["paseo"];
type ListedAgent = Awaited<ReturnType<Paseo["agents"]["list"]>>["entries"][number]["agent"];

export const CLOUD_GEMINI_USAGE_SOURCE_ID = "smart-router-cloud-gemini";
export const CLOUD_GEMINI_SNAPSHOT_FILENAME = "cloud-gemini-snapshot.json";
export const CLOUD_GEMINI_WAKE_STATE_FILENAME = "cloud-gemini-wake-state.json";

const GEMINI_WEB_ORIGIN = "https://gemini.google.com";
const GEMINI_PROBE_ENTRY_URL = `${GEMINI_WEB_ORIGIN}/robots.txt`;
const GEMINI_USAGE_QUERY_SIGNATURE = "2/5lDNmBrHIZkSoin7wYb4bP/STTnKMgWgTsrorauoKeg=";
const GEMINI_USAGE_QUERY_VARIABLES = JSON.stringify({
  g1Request: { entrypoints: ["GEMINI_USAGE_SETTINGS_UPGRADE_BANNER"] },
  workspaceRequest: { recommendationsForSurfaceRequests: [] },
  includeUsageLimits: true,
});

const BRAVE_PATH_RE =
  /(?:^|[\\/])(?:bravesoftware|brave[\s._-]*(?:origin|browser)(?:\.app)?)(?:[\\/]|$)/i;
const DEVTOOLS_WS_PATH_RE = /^\/devtools\/browser\/[A-Za-z0-9_-]+$/;
const MAX_DEVTOOLS_PORT_FILE_BYTES = 4096;

const CDP_CONNECT_TIMEOUT_MS = 3_000;
const CDP_CREATE_TIMEOUT_MS = 4_000;
const CDP_NAVIGATE_TIMEOUT_MS = 5_000;
const CDP_EVAL_TIMEOUT_MS = 7_000;
const CDP_CLOSE_TIMEOUT_MS = 2_000;
const CDP_FETCH_PER_REQUEST_TIMEOUT_MS = 4_500;
const CDP_FETCH_TOTAL_BUDGET_MS = 6_200;
const EGO_PROBE_TIMEOUT_MS = 18_000;
const EGO_FINISH_RESERVE_MS = 2_500;
const EGO_OUTER_SAFETY_MARGIN_MS = 1_500;
const EGO_TIMEOUT_CLEANUP_MS = 4_000;
const EGO_STALE_CLEANUP_BUDGET_MS = 1_000;
const EGO_STALE_SPACE_AGE_MS = 60_000;
const EGO_CREATE_SPACE_TIMEOUT_MS = 3_000;
const EGO_GOTO_TIMEOUT_MS = 5_000;
const EGO_LANDING_EVAL_TIMEOUT_MS = 2_000;
const EGO_FETCH_PER_REQUEST_TIMEOUT_MS = 5_500;
const EGO_FETCH_TOTAL_BUDGET_MS = 8_500;
const EGO_EVAL_TIMEOUT_MS = 9_000;
const EGO_SIGTERM_GRACE_MS = 2_500;
const EGO_PROBE_SPACE_PREFIX = "smart-router-gemini-probe-";
const EGO_RESULT_MARKER = "__CLOUD_GEMINI_EGO__:";
const DEFAULT_ERROR_BACKOFF_MS = 5 * 60_000;
const MIN_CONFIRMATION_GAP_MS = 60_000;
// Weekly resets are ~7 days apart; a 6-hour tolerance absorbs upstream timestamp jitter and DST skew without merging adjacent weeks.
const CYCLE_RESET_JITTER_TOLERANCE_MS = 6 * 3_600_000;
const MAX_AGENT_LIST_PAGES = 20;

export interface CloudGeminiWindow {
  usedPct: number;
  remainingPct: number;
  resetsAt: string | null;
}

export type CloudGeminiProbeStatus =
  | "available"
  | "unauthenticated"
  | "verification_required"
  | "rate_limited"
  | "chrome_not_running"
  | "invalid_profile"
  | "schema_drift"
  | "error";

export interface CloudGeminiSnapshot {
  version: 1;
  status: CloudGeminiProbeStatus;
  observedAt: string;
  planLabel: string | null;
  fiveHourly: CloudGeminiWindow | null;
  weekly: CloudGeminiWindow | null;
  accountSlot: number | null;
  accountFingerprint?: string | null;
  errorMessage: string | null;
}

export const cloudGeminiSnapshotSchema = z.object({
  version: z.literal(1),
  status: z.enum([
    "available",
    "unauthenticated",
    "verification_required",
    "rate_limited",
    "chrome_not_running",
    "invalid_profile",
    "schema_drift",
    "error",
  ]),
  observedAt: z.string(),
  planLabel: z.string().nullable(),
  fiveHourly: z
    .object({
      usedPct: z.number(),
      remainingPct: z.number(),
      resetsAt: z.string().nullable(),
    })
    .nullable(),
  weekly: z
    .object({
      usedPct: z.number(),
      remainingPct: z.number(),
      resetsAt: z.string().nullable(),
    })
    .nullable(),
  accountSlot: z.number().int().min(0).max(9).nullable().default(null),
  accountFingerprint: z.string().nullable().optional(),
  errorMessage: z.string().nullable().default(null),
});

export type CloudGeminiGraphqlParseResult =
  | {
      kind: "ok";
      planLabel: string | null;
      fiveHourly: CloudGeminiWindow | null;
      weekly: CloudGeminiWindow | null;
      accountFingerprint: string | null;
    }
  | { kind: "auth_denied_ambiguous" }
  | { kind: "auth_required" }
  | { kind: "no_windows" }
  | { kind: "schema_drift" };

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function asObject(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

function locateUsageContainer(
  viewer: unknown,
): { location: "nested" | "legacy"; value: unknown } | undefined {
  const fields = asObject(viewer);
  const limits = fields.if_can_see_usage_limits;
  if (isRecord(limits)) {
    const value = asObject(limits.rpcs).getUsageInfo;
    if (value !== undefined) return { location: "nested", value };
  }
  const legacyValue = asObject(fields.rpcs).getUsageInfo;
  return legacyValue === undefined ? undefined : { location: "legacy", value: legacyValue };
}

function isDeniedNullContainer(entry: Record<string, unknown>): boolean {
  const viewer = asObject(asObject(entry.data).viewer);
  if (!Object.hasOwn(viewer, "if_can_see_usage_limits") || viewer.if_can_see_usage_limits !== null) {
    return false;
  }
  const errors = Array.isArray(entry.errors) ? entry.errors.map(asObject) : [];
  return (
    errors.length > 0 &&
    errors.some((err) => {
      const pathArr = Array.isArray(err.path) ? err.path : [];
      const matchesLimitsPath =
        pathArr.length >= 2 &&
        pathArr[0] === "viewer" &&
        pathArr[1] === "if_can_see_usage_limits";
      const code = asObject(asObject(err.extensions).status).code;
      return matchesLimitsPath && (code === 7 || code === 16);
    })
  );
}

function parseIsoReset(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!/^\d{4}-\d{2}-\d{2}T/.test(trimmed)) return null;
  const ms = Date.parse(trimmed);
  return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : null;
}

/**
 * Parses the XSSI-prefixed GraphQL response from `GEMINI_WEB_GRAPHQL/executeQuery` (`UsagePageQuery`),
 * extracting `GXU_FIVE_HOURLY` and `GXU_WEEKLY` pools while ignoring `if_extra_usage_enabled`
 * credits-only siblings and never fabricating zero usage on missing/drifted shapes.
 */
export function parseCloudGeminiGraphqlResponse(bodyText: string): CloudGeminiGraphqlParseResult {
  const trimmed = bodyText.trim();
  if (!trimmed || trimmed.startsWith("<")) {
    return { kind: "auth_required" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed.replace(/^\)\]\}'\s*/, ""));
  } catch {
    return { kind: "schema_drift" };
  }
  if (!Array.isArray(parsed)) return { kind: "schema_drift" };

  const viewerEntries = parsed
    .map(asObject)
    .filter((entry) => Object.hasOwn(asObject(entry.data), "viewer"));
  if (viewerEntries.length === 0) return { kind: "schema_drift" };

  const selected =
    viewerEntries.find((entry) => locateUsageContainer(asObject(entry.data).viewer) !== undefined) ??
    viewerEntries.find((entry) => isDeniedNullContainer(entry)) ??
    viewerEntries[0]!;

  const viewer = asObject(selected.data).viewer;
  if (viewer === null) return { kind: "auth_required" };

  const located = locateUsageContainer(viewer);
  if (!located) {
    return isDeniedNullContainer(selected)
      ? { kind: "auth_denied_ambiguous" }
      : { kind: "schema_drift" };
  }

  if (located.value === null) {
    const errors = Array.isArray(selected.errors) ? selected.errors.map(asObject) : [];
    const expectedPath =
      located.location === "nested"
        ? '["viewer","if_can_see_usage_limits","rpcs","getUsageInfo"]'
        : '["viewer","rpcs","getUsageInfo"]';
    const matchingErrors = errors.filter((err) => JSON.stringify(err.path) === expectedPath);
    if (
      matchingErrors.length > 0 &&
      matchingErrors.every((err) => {
        const code = asObject(asObject(err.extensions).status).code;
        return code === 7 || code === 16;
      })
    ) {
      return { kind: "auth_denied_ambiguous" };
    }
    return { kind: "schema_drift" };
  }

  const usage = asObject(located.value);
  if (!Array.isArray(usage.pools)) return { kind: "schema_drift" };
  const pools = usage.pools.map(asObject);

  const extractPool = (poolType: string): CloudGeminiWindow | null => {
    const entry = pools.find((p) => p.poolType === poolType);
    if (!entry) return null;
    const rawPct = entry.percentageUsed;
    if (typeof rawPct !== "number" || !Number.isFinite(rawPct) || rawPct < 0) return null;
    const usedPct = Math.min(100, Math.max(0, rawPct * 100));
    const remainingPct = Math.min(100, Math.max(0, 100 - usedPct));
    const resetsAt = parseIsoReset(asObject(entry.gxu).windowRefreshesAt);
    return {
      usedPct: Number(usedPct.toFixed(2)),
      remainingPct: Number(remainingPct.toFixed(2)),
      resetsAt,
    };
  };

  const fiveHourly = extractPool("GXU_FIVE_HOURLY");
  const weekly = extractPool("GXU_WEEKLY");
  if (!fiveHourly && !weekly) {
    return { kind: "no_windows" };
  }

  let planLabel: string | null = null;
  if (typeof usage.subscriptionTier === "string" && usage.subscriptionTier.trim()) {
    const tier = usage.subscriptionTier.trim().toUpperCase();
    if (tier === "TIER1") planLabel = "Pro";
    else if (tier === "TIER2" || tier.includes("ULTRA")) planLabel = "Ultra";
    else planLabel = usage.subscriptionTier.trim();
  }

  const viewerObj = asObject(viewer);
  const rawViewerId = [
    viewerObj.id,
    viewerObj.userId,
    viewerObj.obfuscatedGaiaId,
    viewerObj.gaiaId,
    viewerObj.email,
  ].find((v) => typeof v === "string" && v.trim().length > 0) as string | undefined;
  const accountFingerprint = rawViewerId
    ? createHash("sha256").update(rawViewerId.trim().toLowerCase()).digest("hex").slice(0, 16)
    : null;

  return {
    kind: "ok",
    planLabel,
    fiveHourly,
    weekly,
    accountFingerprint,
  };
}

export function isForbiddenBravePath(targetPath: string): boolean {
  return BRAVE_PATH_RE.test(targetPath);
}

/**
 * Validates that the configured Chrome profile directory stays inside the user's home,
 * is an owned real directory, and never points to or resolves through Brave Browser / Brave Origin.
 */
export async function validateSafeChromeProfileDir(
  rawProfileDir: string,
  homeOverride?: string,
): Promise<{ ok: true; canonicalDir: string } | { ok: false; reason: string }> {
  const trimmed = rawProfileDir.trim();
  if (!trimmed) return { ok: false, reason: "Chrome profile directory is empty." };
  if (isForbiddenBravePath(trimmed)) {
    return { ok: false, reason: "Brave browser profile directories are strictly forbidden." };
  }

  const expanded = expandHomePath(trimmed, homeOverride);
  const absTarget = resolve(expanded);
  if (isForbiddenBravePath(absTarget)) {
    return { ok: false, reason: "Brave browser profile directories are strictly forbidden." };
  }

  const baseHome = resolve(homeOverride ?? homedir());
  const realHome = await realpath(baseHome).catch(() => baseHome);

  // Reject any intermediate or final symlink component below the user's home root.
  const relFromBase = relative(baseHome, absTarget);
  const relFromReal = relative(realHome, absTarget);
  let walkRoot: string | null = null;
  let walkRel: string | null = null;
  if (relFromReal && !relFromReal.startsWith("..") && !isAbsolute(relFromReal)) {
    walkRoot = realHome;
    walkRel = relFromReal;
  } else if (relFromBase && !relFromBase.startsWith("..") && !isAbsolute(relFromBase)) {
    walkRoot = baseHome;
    walkRel = relFromBase;
  }
  if (!walkRoot || !walkRel) {
    return { ok: false, reason: "Chrome profile directory must stay inside the user home." };
  }

  const segments = walkRel.split(/[\\/]+/).filter(Boolean);
  let cur = walkRoot;
  let finalStat: Awaited<ReturnType<typeof lstat>> | null = null;
  for (const seg of segments) {
    cur = join(cur, seg);
    let st;
    try {
      st = await lstat(cur);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      return {
        ok: false,
        reason:
          code === "ENOENT"
            ? "Configured Chrome profile directory does not exist."
            : "Cannot inspect configured Chrome profile directory.",
      };
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      return {
        ok: false,
        reason: "Chrome profile directory and its parent components must be real non-symlink directories.",
      };
    }
    finalStat = st;
  }
  if (!finalStat) {
    return { ok: false, reason: "Chrome profile directory must be a subdirectory inside user home." };
  }
  const uid = typeof process.getuid === "function" ? process.getuid() : null;
  if (uid !== null && finalStat.uid !== uid) {
    return { ok: false, reason: "Chrome profile directory must be owned by the current user." };
  }

  const canonicalDir = await realpath(absTarget).catch(() => null);
  if (!canonicalDir) {
    return { ok: false, reason: "Cannot resolve canonical path for Chrome profile directory." };
  }
  if (isForbiddenBravePath(canonicalDir)) {
    return { ok: false, reason: "Brave browser profile directories are strictly forbidden." };
  }
  const rel = relative(realHome, canonicalDir);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
    return { ok: false, reason: "Chrome profile directory must stay inside the user home." };
  }

  return { ok: true, canonicalDir };
}

export async function readLoopbackDevToolsPort(
  canonicalProfileDir: string,
): Promise<{ ok: true; wsUrl: string; port: number } | { ok: false; reason: string }> {
  const portFile = join(canonicalProfileDir, "DevToolsActivePort");
  const flags =
    constants.O_RDONLY |
    (typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0) |
    (typeof constants.O_NONBLOCK === "number" ? constants.O_NONBLOCK : 0);
  let fh: Awaited<ReturnType<typeof open>> | null = null;
  try {
    fh = await open(portFile, flags);
    const st = await fh.stat();
    const uid = typeof process.getuid === "function" ? process.getuid() : null;
    if (!st.isFile() || (uid !== null && st.uid !== uid) || st.size <= 0 || st.size > MAX_DEVTOOLS_PORT_FILE_BYTES) {
      return { ok: false, reason: "DevToolsActivePort is invalid or unreadable." };
    }
    const content = await fh.readFile("utf8");
    const lines = content
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    if (lines.length < 2) {
      return { ok: false, reason: "DevToolsActivePort is incomplete." };
    }
    const port = Number(lines[0]);
    const wsPath = lines[1]!;
    if (!Number.isInteger(port) || port < 1 || port > 65535 || !DEVTOOLS_WS_PATH_RE.test(wsPath)) {
      return { ok: false, reason: "DevToolsActivePort contains an invalid port or path." };
    }
    return { ok: true, wsUrl: `ws://127.0.0.1:${port}${wsPath}`, port };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    return {
      ok: false,
      reason:
        code === "ENOENT"
          ? "Chrome DevToolsActivePort not found (Chrome not running)."
          : "Cannot read DevToolsActivePort.",
    };
  } finally {
    await fh?.close().catch(() => {});
  }
}

interface CdpMessage {
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code?: number; message?: string };
  sessionId?: string;
}

class LoopbackCdpClient {
  private ws: WebSocket | null = null;
  private nextId = 1;
  private readonly pending = new Map<
    number,
    {
      resolve: (value: Record<string, unknown>) => void;
      reject: (error: Error) => void;
      timer: ReturnType<typeof setTimeout>;
      onLateResult?: (result: Record<string, unknown>) => void | Promise<void>;
    }
  >();
  private readonly lateHandlers = new Map<
    number,
    (result: Record<string, unknown>) => void | Promise<void>
  >();
  private readonly lateCleanupPromises = new Set<Promise<void>>();
  private readonly lateDrainWaiters = new Set<() => void>();
  private closed = false;

  async connect(wsUrl: string, timeoutMs = CDP_CONNECT_TIMEOUT_MS): Promise<void> {
    if (typeof globalThis.WebSocket !== "function") {
      throw new Error("Node runtime lacks built-in WebSocket support for loopback CDP.");
    }
    const parsed = new URL(wsUrl);
    if (parsed.protocol !== "ws:" || parsed.hostname !== "127.0.0.1") {
      throw new Error("CDP endpoint must use loopback ws://127.0.0.1.");
    }
    await new Promise<void>((resolveConnect, rejectConnect) => {
      let settled = false;
      const ws = new WebSocket(wsUrl);
      this.ws = ws;

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          ws.close();
        } catch {
        }
        rejectConnect(new Error("CDP connect timed out."));
      }, timeoutMs);
      timer.unref?.();

      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) rejectConnect(err);
        else resolveConnect();
      };

      ws.addEventListener("open", () => finish());
      ws.addEventListener("error", () => finish(new Error("CDP connection failed.")));
      ws.addEventListener("close", () => {
        this.closed = true;
        finish(new Error("CDP connection closed before opening."));
        for (const [id, req] of this.pending.entries()) {
          clearTimeout(req.timer);
          req.reject(new Error("CDP connection closed."));
          this.pending.delete(id);
        }
      });
      ws.addEventListener("message", (event) => {
        const raw = typeof event.data === "string" ? event.data : String(event.data ?? "");
        let msg: CdpMessage;
        try {
          msg = JSON.parse(raw) as CdpMessage;
        } catch {
          return;
        }
        if (typeof msg.id !== "number") return;
        const req = this.pending.get(msg.id);
        if (req) {
          clearTimeout(req.timer);
          this.pending.delete(msg.id);
          if (msg.error) {
            req.reject(new Error(msg.error.message || `CDP error ${msg.error.code ?? ""}`));
          } else {
            req.resolve(msg.result ?? {});
          }
          return;
        }
        const late = this.lateHandlers.get(msg.id);
        if (late) {
          this.lateHandlers.delete(msg.id);
          if (!msg.error && msg.result) {
            try {
              const maybePromise = late(msg.result);
              if (maybePromise && typeof maybePromise.then === "function") {
                const tracked = Promise.resolve(maybePromise)
                  .catch(() => {})
                  .finally(() => {
                    this.lateCleanupPromises.delete(tracked);
                    this.notifyLateDrainIfEmpty();
                  });
                this.lateCleanupPromises.add(tracked);
              }
            } catch {
            }
          }
          this.notifyLateDrainIfEmpty();
        }
      });
    });
  }

  private notifyLateDrainIfEmpty(): void {
    if (this.lateHandlers.size === 0 && this.lateCleanupPromises.size === 0) {
      for (const waiter of this.lateDrainWaiters) waiter();
      this.lateDrainWaiters.clear();
    }
  }

  isOpen(): boolean {
    return Boolean(this.ws && !this.closed && this.ws.readyState === WebSocket.OPEN);
  }

  async waitForLateHandlers(timeoutMs = 1_500): Promise<void> {
    if (!this.isOpen()) return;
    if (this.lateHandlers.size === 0 && this.lateCleanupPromises.size === 0) return;
    await new Promise<void>((resolveWait) => {
      const done = () => {
        clearTimeout(timer);
        this.lateDrainWaiters.delete(done);
        resolveWait();
      };
      const timer = setTimeout(done, timeoutMs);
      timer.unref?.();
      this.lateDrainWaiters.add(done);
    });
  }

  send(
    method: string,
    params: Record<string, unknown>,
    options?: {
      sessionId?: string;
      timeoutMs?: number;
      onLateResult?: (result: Record<string, unknown>) => void | Promise<void>;
    },
  ): Promise<Record<string, unknown>> {
    if (!this.ws || this.closed || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error("CDP socket is not open."));
    }
    const id = this.nextId++;
    const timeoutMs = options?.timeoutMs ?? 4_000;
    return new Promise((resolveReq, rejectReq) => {
      const timer = setTimeout(() => {
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);
        if (entry.onLateResult) {
          this.lateHandlers.set(id, entry.onLateResult);
        }
        rejectReq(new Error(`CDP ${method} timed out.`));
      }, timeoutMs);
      timer.unref?.();

      this.pending.set(id, {
        resolve: resolveReq,
        reject: rejectReq,
        timer,
        onLateResult: options?.onLateResult,
      });

      const payload: Record<string, unknown> = { id, method, params };
      if (options?.sessionId) payload.sessionId = options.sessionId;
      try {
        this.ws!.send(JSON.stringify(payload));
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        rejectReq(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  close(): void {
    this.closed = true;
    for (const [id, req] of this.pending.entries()) {
      clearTimeout(req.timer);
      req.reject(new Error("CDP client disposed."));
      this.pending.delete(id);
    }
    this.lateHandlers.clear();
    try {
      this.ws?.close();
    } catch {
    }
    this.ws = null;
  }
}

interface EvaluatedGeminiFetchResponse {
  origin: string;
  href: string;
  attempts: Array<{
    slot: number | null;
    status: number;
    redirected: boolean;
    url: string;
    bodyText: string;
  }>;
  error?: string;
}

function buildGeminiEvaluateExpression(
  explicitSlot: number | undefined,
  options?: { perFetchTimeoutMs?: number; totalBudgetMs?: number },
): string {
  const slotsJson = JSON.stringify(
    explicitSlot !== undefined ? [explicitSlot] : [null, 1, 2, 3],
  );
  const sigJson = JSON.stringify(GEMINI_USAGE_QUERY_SIGNATURE);
  const varsJson = JSON.stringify(GEMINI_USAGE_QUERY_VARIABLES);
  const perFetchTimeoutMs = Math.max(250, options?.perFetchTimeoutMs ?? EGO_FETCH_PER_REQUEST_TIMEOUT_MS);
  const totalBudgetMs = Math.max(perFetchTimeoutMs, options?.totalBudgetMs ?? EGO_FETCH_TOTAL_BUDGET_MS);
  return `(async () => {
    const origin = location.origin;
    const href = location.href;
    if (origin !== ${JSON.stringify(GEMINI_WEB_ORIGIN)}) {
      return { origin, href, attempts: [] };
    }
    const slots = ${slotsJson};
    const sig = ${sigJson};
    const vars = ${varsJson};
    const attempts = [];
    const deadline = Date.now() + ${totalBudgetMs};
    for (const slot of slots) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        return { origin, href, attempts, error: "Gemini web quota fetch timed out." };
      }
      const prefix = slot === null ? "" : "/u/" + slot;
      const url = prefix + "/_/BardChatUi/graphql/schemas/GEMINI_WEB_GRAPHQL/executeQuery?query_signature=" +
        encodeURIComponent(sig) + "&variables=" + encodeURIComponent(vars);
      const reqTimeoutMs = Math.min(${perFetchTimeoutMs}, remaining);
      const controller = typeof AbortController === "function" ? new AbortController() : null;
      const timer = controller ? setTimeout(() => controller.abort(), reqTimeoutMs) : null;
      try {
        const res = await fetch(url, {
          credentials: "include",
          headers: { Accept: "application/json" },
          ...(controller ? { signal: controller.signal } : {})
        });
        const bodyText = await res.text();
        attempts.push({
          slot,
          status: res.status,
          redirected: Boolean(res.redirected),
          url: String(res.url || ""),
          bodyText: bodyText.slice(0, 196608)
        });
        // Stop early on HTTP 200 unless response is an ambiguous null/permission denial.
        if (res.status === 200 && !bodyText.trimStart().startsWith("<") && !/DATA_FETCHING_EXCEPTION/.test(bodyText)) {
          break;
        }
        if (res.status === 429 || res.status >= 500) break;
        if (/google\\.com\\/sorry/i.test(String(res.url || ""))) break;
        if (/accounts\\.google\\.com/i.test(String(res.url || ""))) break;
      } catch (err) {
        const isAbort = Boolean(controller && controller.signal.aborted);
        return {
          origin,
          href,
          attempts,
          error: isAbort
            ? "Gemini web quota fetch timed out."
            : String(err && err.message ? err.message : err)
        };
      } finally {
        if (timer !== null) clearTimeout(timer);
      }
    }
    return { origin, href, attempts };
  })()`;
}

type MakeSnapFn = (
  status: CloudGeminiProbeStatus,
  patch?: Partial<Omit<CloudGeminiSnapshot, "version" | "status" | "observedAt">>,
) => CloudGeminiSnapshot;

function evaluateGeminiAttempts(
  evaluated: EvaluatedGeminiFetchResponse | null | undefined,
  makeSnap: MakeSnapFn,
): CloudGeminiSnapshot {
  if (!evaluated || !Array.isArray(evaluated.attempts) || evaluated.attempts.length === 0) {
    return makeSnap("error", {
      errorMessage: evaluated?.error || "Gemini web quota request returned no attempts.",
    });
  }

  let sawAuthDenied = false;
  let sawNoWindows = false;
  let sawSchemaDrift = false;
  for (const attempt of evaluated.attempts) {
    if (/google\.com\/sorry/i.test(attempt.url)) {
      return makeSnap("verification_required", {
        errorMessage: "Google requires human verification; open gemini.google.com/usage and refresh.",
      });
    }
    if (/accounts\.google\.com/i.test(attempt.url) || attempt.status === 401 || attempt.status === 403) {
      sawAuthDenied = true;
      continue;
    }
    if (attempt.status === 429) {
      return makeSnap("rate_limited", {
        errorMessage: "Gemini web quota query was rate-limited (HTTP 429).",
      });
    }
    if (attempt.status >= 500 || attempt.status !== 200) {
      return makeSnap("error", {
        errorMessage: `Gemini web quota endpoint returned HTTP ${attempt.status}.`,
      });
    }

    const parsed = parseCloudGeminiGraphqlResponse(attempt.bodyText);
    if (parsed.kind === "ok") {
      return makeSnap("available", {
        planLabel: parsed.planLabel,
        fiveHourly: parsed.fiveHourly,
        weekly: parsed.weekly,
        accountSlot: attempt.slot,
        accountFingerprint: parsed.accountFingerprint,
        errorMessage: null,
      });
    }
    if (parsed.kind === "auth_denied_ambiguous" || parsed.kind === "auth_required") {
      sawAuthDenied = true;
      continue;
    }
    if (parsed.kind === "no_windows") {
      sawNoWindows = true;
      break;
    }
    sawSchemaDrift = true;
    break;
  }

  if (sawSchemaDrift) {
    return makeSnap("schema_drift", {
      errorMessage: "Gemini web quota response schema changed; refusing to fabricate 0%.",
    });
  }
  // If a multi-slot scan aborted early (e.g. fetch timeout/network error on a subsequent account
  // slot), never turn earlier 401/empty-window probes into a false `unauthenticated` alert.
  if (evaluated.error) {
    return makeSnap("error", {
      errorMessage: evaluated.error,
    });
  }
  if (sawNoWindows) {
    return makeSnap("unauthenticated", {
      errorMessage: "Current Google account returned no Gemini 5h/weekly quota windows.",
    });
  }
  if (sawAuthDenied) {
    return makeSnap("unauthenticated", {
      errorMessage: "Google Gemini is not signed in or session expired in browser.",
    });
  }
  return makeSnap("error", { errorMessage: "Unable to read Cloud Gemini quota." });
}

export type EgoProbeRunner = (params: {
  egoBin: string;
  script: string;
  timeoutMs: number;
  termGraceMs?: number;
}) => Promise<{ code: number; stdout: string; stderr: string }>;

function signalEgoProcessGroup(
  child: ChildProcess,
  signal: NodeJS.Signals,
  detached: boolean,
): void {
  if (detached && typeof child.pid === "number" && child.pid > 0) {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code === "ESRCH") return;
    }
  }
  try {
    child.kill(signal);
  } catch {
  }
}

export function defaultRunEgoProbe(params: {
  egoBin: string;
  script: string;
  timeoutMs: number;
  termGraceMs?: number;
}): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolveRun, rejectRun) => {
    const detached = process.platform !== "win32";
    const termGraceMs = Math.max(
      50,
      params.termGraceMs ?? Math.min(EGO_SIGTERM_GRACE_MS, Math.max(250, Math.floor(params.timeoutMs / 2))),
    );
    const child = spawn(params.egoBin, ["nodejs"], {
      env: process.env,
      stdio: ["pipe", "pipe", "pipe"],
      detached,
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timedOut = false;
    let killTimer: ReturnType<typeof setTimeout> | null = null;
    let hardRejectTimer: ReturnType<typeof setTimeout> | null = null;

    const clearAllTimers = () => {
      clearTimeout(timer);
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = null;
      }
      if (hardRejectTimer) {
        clearTimeout(hardRejectTimer);
        hardRejectTimer = null;
      }
    };

    const finishTimeout = () => {
      if (settled) return;
      settled = true;
      clearAllTimers();
      signalEgoProcessGroup(child, "SIGKILL", detached);
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
      rejectRun(new Error(`ego-browser probe timed out after ${params.timeoutMs}ms`));
    };

    const timer = setTimeout(() => {
      if (settled || timedOut) return;
      timedOut = true;
      signalEgoProcessGroup(child, "SIGTERM", detached);
      killTimer = setTimeout(() => {
        if (settled) return;
        signalEgoProcessGroup(child, "SIGKILL", detached);
        hardRejectTimer = setTimeout(finishTimeout, 250);
        hardRejectTimer.unref?.();
      }, termGraceMs);
      killTimer.unref?.();
    }, params.timeoutMs);
    timer.unref?.();

    child.stdin.on("error", () => {});
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d) => {
      stdout += d;
    });
    child.stderr.on("data", (d) => {
      stderr += d;
    });
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearAllTimers();
      rejectRun(err);
    });
    child.on("close", (code) => {
      if (settled) return;
      if (timedOut) {
        finishTimeout();
        return;
      }
      settled = true;
      clearAllTimers();
      resolveRun({ code: code ?? 1, stdout, stderr });
    });
    child.stdin.write(params.script, "utf8");
    child.stdin.end();
  });
}

const EGO_TIMEOUT_RE = /\b(?:timed?\s*out|timeout)\b|ETIMEDOUT/i;
const BROWSER_NET_ERROR_RE = /\bnet::ERR_/i;
const EGO_UNAVAILABLE_CONNECT_RE =
  /onboarding|ENOENT|ECONNREFUSED|not found|not running|unavailable|\bconnect(?:ion|ing|ed)?\b/i;
const EGO_UNAVAILABLE_RUNTIME_RE =
  /onboarding|ENOENT|ECONNREFUSED|not running|ego(?:-browser|\s+lite)?\s+is\s+unavailable|failed to connect to ego|cannot connect to ego|target closed|browser has been closed|socket hang up/i;

function isEgoUnavailableError(message: string, stage?: unknown): boolean {
  if (!message) return false;
  if (EGO_TIMEOUT_RE.test(message) || BROWSER_NET_ERROR_RE.test(message)) return false;
  if (stage === "navigate" || stage === "evaluate") {
    return EGO_UNAVAILABLE_RUNTIME_RE.test(message);
  }
  return EGO_UNAVAILABLE_CONNECT_RE.test(message);
}

export function isEgoBrowserProfileSpec(rawDir: string): boolean {
  const normalized = rawDir.trim().toLowerCase();
  return normalized === "ego" || normalized === "ego-browser" || normalized === "ego-lite";
}

export async function probeCloudGeminiViaEgo(params: {
  accountIndex?: number;
  homeOverride?: string;
  now?: () => number;
  egoRunner?: EgoProbeRunner;
  egoTimeoutMs?: number;
  egoTermGraceMs?: number;
}): Promise<CloudGeminiSnapshot> {
  const nowFn = params.now ?? Date.now;
  const makeSnap: MakeSnapFn = (status, patch) => ({
    version: 1,
    status,
    observedAt: new Date(nowFn()).toISOString(),
    planLabel: patch?.planLabel ?? null,
    fiveHourly: patch?.fiveHourly ?? null,
    weekly: patch?.weekly ?? null,
    accountSlot: patch?.accountSlot ?? null,
    accountFingerprint: patch?.accountFingerprint ?? null,
    errorMessage: patch?.errorMessage ?? null,
  });

  const home = resolve(params.homeOverride ?? homedir());
  const egoBin = join(home, ".local", "bin", "ego-browser");
  const outerTimeoutMs = Math.max(200, params.egoTimeoutMs ?? EGO_PROBE_TIMEOUT_MS);
  const finishReserveMs = Math.min(
    EGO_FINISH_RESERVE_MS,
    Math.max(150, Math.floor(outerTimeoutMs * 0.2)),
  );
  const safetyMarginMs = Math.min(
    EGO_OUTER_SAFETY_MARGIN_MS,
    Math.max(100, Math.floor(outerTimeoutMs * 0.1)),
  );
  const workBudgetMs = Math.max(200, outerTimeoutMs - finishReserveMs - safetyMarginMs);
  const evalTotalBudgetMs = Math.min(EGO_FETCH_TOTAL_BUDGET_MS, workBudgetMs);
  const evalPerFetchMs = Math.min(EGO_FETCH_PER_REQUEST_TIMEOUT_MS, evalTotalBudgetMs);
  const evalExpr = buildGeminiEvaluateExpression(params.accountIndex, {
    perFetchTimeoutMs: evalPerFetchMs,
    totalBudgetMs: evalTotalBudgetMs,
  });
  const probeCreatedAtMs = Math.max(0, Math.floor(nowFn()));
  const spaceName = `${EGO_PROBE_SPACE_PREFIX}${probeCreatedAtMs.toString(36)}-${randomBytes(4).toString("hex")}`;
  const script = `
const currentSpaceName = ${JSON.stringify(spaceName)};
const workDeadline = Date.now() + ${workBudgetMs};
const remainingWorkMs = (cap) => Math.max(0, Math.min(cap, workDeadline - Date.now()));
const withTimeout = (promise, ms, label) => {
  if (ms <= 0) return Promise.reject(new Error(label + " timed out after 0ms"));
  let timer = null;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(label + " timed out after " + ms + "ms")), ms);
    }),
  ]).finally(() => {
    if (timer !== null) clearTimeout(timer);
  });
};
const isStaleProbeSpace = (name) => {
  if (typeof name !== "string" || name === currentSpaceName) return false;
  if (!name.startsWith(${JSON.stringify(EGO_PROBE_SPACE_PREFIX)})) return false;
  const suffix = name.slice(${EGO_PROBE_SPACE_PREFIX.length});
  if (/^[0-9a-f]{8}$/.test(suffix)) return true;
  const match = /^([0-9a-z]+)-[0-9a-f]{8}$/.exec(suffix);
  if (!match) return false;
  const createdMs = Number.parseInt(match[1], 36);
  return Number.isFinite(createdMs) && (${probeCreatedAtMs} - createdMs) >= ${EGO_STALE_SPACE_AGE_MS};
};
const cleanupStaleSpaces = async () => {
  if (typeof listTaskSpaces !== "function" || typeof useTaskSpace !== "function") return;
  const cleanupBudget = remainingWorkMs(${EGO_STALE_CLEANUP_BUDGET_MS});
  if (cleanupBudget <= 100) return;
  const deadline = Math.min(workDeadline, Date.now() + cleanupBudget);
  const spaces = await withTimeout(listTaskSpaces(), Math.max(100, deadline - Date.now()), "listTaskSpaces").catch(() => []);
  if (!Array.isArray(spaces)) return;
  for (const space of spaces) {
    const remaining = deadline - Date.now();
    if (remaining <= 100) break;
    if (!space || space.ownership !== "agent" || !isStaleProbeSpace(space.name)) continue;
    try {
      const staleTask = await withTimeout(useTaskSpace(space.id ?? space.name), Math.min(800, remaining), "useTaskSpace");
      if (staleTask && typeof staleTask.finish === "function") {
        const finishLeft = deadline - Date.now();
        if (finishLeft > 50) {
          await withTimeout(staleTask.finish({ keep: [] }), Math.min(800, finishLeft), "staleTask.finish");
        }
      }
    } catch {}
  }
};
let task = null;
let finishPromise = null;
const cleanupTask = async () => {
  if (!task) return;
  if (!finishPromise) {
    finishPromise = withTimeout(
      Promise.resolve(task.finish({ keep: [] })).catch(() => {}),
      ${finishReserveMs},
      "task.finish",
    ).catch(() => {});
    task = null;
  }
  await finishPromise;
};
const onSignal = () => {
  void cleanupTask().finally(() => {
    if (typeof process !== "undefined" && typeof process.exit === "function") {
      process.exit(143);
    }
  });
};
if (typeof process !== "undefined" && typeof process.once === "function") {
  process.once("SIGTERM", onSignal);
  process.once("SIGINT", onSignal);
}
let stage = "connect";
try {
  await cleanupStaleSpaces();
  task = await withTimeout(
    createTaskSpace(currentSpaceName),
    remainingWorkMs(${EGO_CREATE_SPACE_TIMEOUT_MS}),
    "createTaskSpace",
  );
  stage = "navigate";
  const page = task.page("p1");
  const gotoBudget = remainingWorkMs(${EGO_GOTO_TIMEOUT_MS});
  if (gotoBudget <= 0) throw new Error("page.goto timed out after 0ms");
  await withTimeout(
    page.goto(${JSON.stringify(GEMINI_PROBE_ENTRY_URL)}, {
      timeout: gotoBudget,
      waitUntil: "domcontentloaded",
    }),
    remainingWorkMs(gotoBudget + 500),
    "page.goto",
  );
  stage = "evaluate";
  const landing = await withTimeout(
    page.evaluate(() => ({ origin: location.origin, href: location.href })),
    remainingWorkMs(${EGO_LANDING_EVAL_TIMEOUT_MS}),
    "landing.evaluate",
  );
  if (/google\\.com\\/sorry/i.test(landing.href || "")) {
    console.log(${JSON.stringify(EGO_RESULT_MARKER)} + JSON.stringify({ kind: "verification_required" }));
  } else if (/accounts\\.google\\.com/i.test(landing.href || "")) {
    console.log(${JSON.stringify(EGO_RESULT_MARKER)} + JSON.stringify({ kind: "unauthenticated" }));
  } else if (landing.origin !== ${JSON.stringify(GEMINI_WEB_ORIGIN)}) {
    console.log(${JSON.stringify(EGO_RESULT_MARKER)} + JSON.stringify({ kind: "origin_error", href: landing.href || "" }));
  } else {
    const evaluated = await withTimeout(
      page.evaluate(() => (${evalExpr})),
      remainingWorkMs(${EGO_EVAL_TIMEOUT_MS}),
      "quota.evaluate",
    );
    console.log(${JSON.stringify(EGO_RESULT_MARKER)} + JSON.stringify({ kind: "evaluated", evaluated }));
  }
} catch (err) {
  console.log(${JSON.stringify(EGO_RESULT_MARKER)} + JSON.stringify({ kind: "error", stage, message: String(err && err.message ? err.message : err) }));
} finally {
  await cleanupTask();
  if (typeof process !== "undefined" && typeof process.off === "function") {
    process.off("SIGTERM", onSignal);
    process.off("SIGINT", onSignal);
  }
}
`;

  const runner = params.egoRunner ?? defaultRunEgoProbe;
  const cleanupTimedOutSpace = async () => {
    const cleanupScript = `
const targetName = ${JSON.stringify(spaceName)};
try {
  if (typeof useTaskSpace === "function") {
    const stale = await useTaskSpace(targetName);
    if (stale && typeof stale.finish === "function") {
      await stale.finish({ keep: [] });
    }
  }
} catch {}
`;
    const cleanupTimeoutMs = Math.min(EGO_TIMEOUT_CLEANUP_MS, Math.max(500, outerTimeoutMs));
    await runner({
      egoBin,
      script: cleanupScript,
      timeoutMs: cleanupTimeoutMs,
      ...(params.egoTermGraceMs !== undefined ? { termGraceMs: params.egoTermGraceMs } : {}),
    }).catch(() => {});
  };

  try {
    const res = await runner({
      egoBin,
      script,
      timeoutMs: outerTimeoutMs,
      ...(params.egoTermGraceMs !== undefined ? { termGraceMs: params.egoTermGraceMs } : {}),
    });
    const lines = res.stdout.split(/\r?\n/);
    let payload: Record<string, unknown> | null = null;
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const idx = lines[i].indexOf(EGO_RESULT_MARKER);
      if (idx !== -1) {
        try {
          payload = JSON.parse(lines[i].slice(idx + EGO_RESULT_MARKER.length)) as Record<string, unknown>;
        } catch {
          payload = null;
        }
        break;
      }
    }
    if (!payload) {
      const combined = `${res.stderr} ${res.stdout}`.trim();
      if (isEgoUnavailableError(combined)) {
        return makeSnap("chrome_not_running", {
          errorMessage: `ego-browser is unavailable: ${combined.slice(0, 120)}`,
        });
      }
      return makeSnap("error", {
        errorMessage: `ego-browser Gemini probe returned no result (exit ${res.code}).`,
      });
    }
    if (payload.kind === "verification_required") {
      return makeSnap("verification_required", {
        errorMessage: "Google requires human verification; open gemini.google.com/usage in ego lite and refresh.",
      });
    }
    if (payload.kind === "unauthenticated") {
      return makeSnap("unauthenticated", {
        errorMessage: "Google Gemini is not signed in inside ego lite.",
      });
    }
    if (payload.kind === "origin_error") {
      return makeSnap("error", {
        errorMessage: "Failed to establish gemini.google.com same-origin context in ego lite.",
      });
    }
    if (payload.kind === "evaluated") {
      return evaluateGeminiAttempts(payload.evaluated as EvaluatedGeminiFetchResponse, makeSnap);
    }
    const payloadError = String(payload.message ?? "unknown");
    if (isEgoUnavailableError(payloadError, payload.stage)) {
      return makeSnap("chrome_not_running", {
        errorMessage: `ego-browser is unavailable: ${payloadError.slice(0, 120)}`,
      });
    }
    return makeSnap("error", {
      errorMessage: `ego-browser Gemini probe failed: ${payloadError.slice(0, 120)}`,
    });
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    // Real ego-browser executes scripts inside a shared Helper process that does not receive CLI SIGTERM.
    // On outer timeout, run one bounded out-of-band round targeting only this probe's unique space name.
    if (/timed out/i.test(msg)) {
      await cleanupTimedOutSpace();
    }
    if (isEgoUnavailableError(msg)) {
      return makeSnap("chrome_not_running", {
        errorMessage: `ego-browser is not installed or not running: ${msg.slice(0, 120)}`,
      });
    }
    return makeSnap("error", {
      errorMessage: `Cloud Gemini ego probe failed: ${msg.slice(0, 120)}`,
    });
  }
}

export async function probeCloudGeminiViaCdp(params: {
  chromeProfileDir: string;
  accountIndex?: number;
  homeOverride?: string;
  now?: () => number;
  egoRunner?: EgoProbeRunner;
}): Promise<CloudGeminiSnapshot> {
  if (isEgoBrowserProfileSpec(params.chromeProfileDir)) {
    return probeCloudGeminiViaEgo({
      accountIndex: params.accountIndex,
      homeOverride: params.homeOverride,
      now: params.now,
      egoRunner: params.egoRunner,
    });
  }
  const nowFn = params.now ?? Date.now;
  const makeSnap: MakeSnapFn = (status, patch) => ({
    version: 1,
    status,
    observedAt: new Date(nowFn()).toISOString(),
    planLabel: patch?.planLabel ?? null,
    fiveHourly: patch?.fiveHourly ?? null,
    weekly: patch?.weekly ?? null,
    accountSlot: patch?.accountSlot ?? null,
    accountFingerprint: patch?.accountFingerprint ?? null,
    errorMessage: patch?.errorMessage ?? null,
  });

  const validated = await validateSafeChromeProfileDir(params.chromeProfileDir, params.homeOverride);
  if (!validated.ok) {
    return makeSnap("invalid_profile", { errorMessage: validated.reason });
  }
  const portRes = await readLoopbackDevToolsPort(validated.canonicalDir);
  if (!portRes.ok) {
    return makeSnap("chrome_not_running", { errorMessage: portRes.reason });
  }

  const cdp = new LoopbackCdpClient();
  let createdTargetId: string | null = null;
  let abortedOrTimedOut = false;
  let createTargetTimedOut = false;
  const preExistingTargetIds = new Set<string>();

  const closeTargetBestEffort = async (targetId: string) => {
    try {
      await cdp.send("Target.closeTarget", { targetId }, { timeoutMs: CDP_CLOSE_TIMEOUT_MS });
    } catch {
    }
  };

  try {
    await cdp.connect(portRes.wsUrl, CDP_CONNECT_TIMEOUT_MS);

    const preTargetsRes = await cdp
      .send("Target.getTargets", {}, { timeoutMs: 1_500 })
      .catch(() => null);
    const preInfos = Array.isArray(preTargetsRes?.targetInfos) ? preTargetsRes.targetInfos : [];
    for (const info of preInfos) {
      const tid = isRecord(info) && typeof info.targetId === "string" ? info.targetId : null;
      if (tid) preExistingTargetIds.add(tid);
    }

    let createRes: Record<string, unknown>;
    try {
      createRes = await cdp.send(
        "Target.createTarget",
        { url: GEMINI_PROBE_ENTRY_URL, background: true },
        {
          timeoutMs: CDP_CREATE_TIMEOUT_MS,
          onLateResult: async (late) => {
            const lateId = typeof late.targetId === "string" ? late.targetId : null;
            if (lateId && abortedOrTimedOut) {
              await closeTargetBestEffort(lateId);
            }
          },
        },
      );
    } catch (err) {
      createTargetTimedOut = true;
      throw err;
    }
    createdTargetId = typeof createRes.targetId === "string" ? createRes.targetId : null;
    if (!createdTargetId) {
      return makeSnap("error", { errorMessage: "CDP did not return a targetId." });
    }

    const attachRes = await cdp.send(
      "Target.attachToTarget",
      { targetId: createdTargetId, flatten: true },
      { timeoutMs: CDP_CONNECT_TIMEOUT_MS },
    );
    const sessionId = typeof attachRes.sessionId === "string" ? attachRes.sessionId : null;
    if (!sessionId) {
      return makeSnap("error", { errorMessage: "CDP failed to attach to temporary probe target." });
    }

    // Wait boundedly for navigation to establish `https://gemini.google.com` origin (or redirect).
    const navDeadline = Date.now() + CDP_NAVIGATE_TIMEOUT_MS;
    let landedHref = "";
    let landedOrigin = "";
    while (Date.now() < navDeadline) {
      const check = await cdp.send(
        "Runtime.evaluate",
        {
          expression: "({ origin: location.origin, href: location.href, ready: document.readyState })",
          returnByValue: true,
        },
        { sessionId, timeoutMs: 2_000 },
      );
      const val = asObject(asObject(check.result).value);
      landedOrigin = typeof val.origin === "string" ? val.origin : "";
      landedHref = typeof val.href === "string" ? val.href : "";
      const ready = typeof val.ready === "string" ? val.ready : "";
      if (/google\.com\/sorry/i.test(landedHref)) {
        return makeSnap("verification_required", {
          errorMessage: "Google 需要人机验证，请在已登录 Chrome 打开 gemini.google.com/usage 后刷新。",
        });
      }
      if (/accounts\.google\.com/i.test(landedHref)) {
        return makeSnap("unauthenticated", {
          errorMessage: "Chrome 中的 Google Gemini 尚未登录。",
        });
      }
      if (landedOrigin === GEMINI_WEB_ORIGIN && (ready === "interactive" || ready === "complete")) {
        break;
      }
      await new Promise((r) => setTimeout(r, 150));
    }

    if (landedOrigin !== GEMINI_WEB_ORIGIN) {
      return makeSnap("error", {
        errorMessage: "未能建立 gemini.google.com 同源上下文，请确认网络与 Chrome 状态。",
      });
    }

    const evalRes = await cdp.send(
      "Runtime.evaluate",
      {
        expression: buildGeminiEvaluateExpression(params.accountIndex, {
          perFetchTimeoutMs: CDP_FETCH_PER_REQUEST_TIMEOUT_MS,
          totalBudgetMs: CDP_FETCH_TOTAL_BUDGET_MS,
        }),
        awaitPromise: true,
        returnByValue: true,
      },
      { sessionId, timeoutMs: CDP_EVAL_TIMEOUT_MS },
    );
    const evaluated = asObject(asObject(evalRes.result).value) as unknown as EvaluatedGeminiFetchResponse;
    return evaluateGeminiAttempts(evaluated, makeSnap);
  } catch (error) {
    abortedOrTimedOut = true;
    const msg = error instanceof Error ? error.message : String(error);
    if (/connect|closed|ECONNREFUSED/i.test(msg)) {
      return makeSnap("chrome_not_running", { errorMessage: "未连接到已运行的 Chrome 调试端口。" });
    }
    return makeSnap("error", { errorMessage: `Cloud Gemini 探针超时或失败：${msg.slice(0, 120)}` });
  } finally {
    abortedOrTimedOut = true;
    if (createdTargetId) {
      await closeTargetBestEffort(createdTargetId);
    } else if (createTargetTimedOut && cdp.isOpen()) {
      // Keep the loopback socket open briefly so a late Target.createTarget reply (or newly
      // materialized probe tab) can still be closed cleanly before closing the WebSocket.
      await cdp.waitForLateHandlers(1_500);
      if (cdp.isOpen()) {
        const postTargets = await cdp
          .send("Target.getTargets", {}, { timeoutMs: 1_000 })
          .catch(() => null);
        const postInfos = Array.isArray(postTargets?.targetInfos) ? postTargets.targetInfos : [];
        for (const info of postInfos) {
          if (!isRecord(info)) continue;
          const tid = typeof info.targetId === "string" ? info.targetId : null;
          const url = typeof info.url === "string" ? info.url : "";
          if (
            tid &&
            !preExistingTargetIds.has(tid) &&
            url.startsWith(GEMINI_PROBE_ENTRY_URL)
          ) {
            await closeTargetBestEffort(tid);
          }
        }
      }
    }
    cdp.close();
  }
}

const persistedCloudGeminiWakeDeliverySchema = z.object({
  // Keep the original slot digest readable by older installations.
  scopeKey: z.string(),
  accountKey: z.string().regex(/^[0-9a-f]{16}$/).optional(),
  weeklyResetBucket: z.number().int(),
  weeklyResetMs: z.number().optional(),
  targetKey: z.string(),
  status: z.enum(["claimed", "confirmed", "uncertain"]),
  messageId: z.string(),
  claimedAtMs: z.number(),
  confirmedAtMs: z.number().optional(),
  wakesInCycle: z.number().int().min(1).default(1),
  baselineWeeklyUsedPct: z.number().min(0).max(100).optional(),
});

const persistedCloudGeminiWakeStateSchema = z.object({
  version: z.union([z.literal(1), z.literal(2)]),
  deliveries: z.record(z.string(), persistedCloudGeminiWakeDeliverySchema),
  lastWakeAtMsByTarget: z.record(z.string(), z.number()).default({}),
  updatedAt: z.string().optional(),
});

type PersistedCloudGeminiWakeDelivery = z.output<typeof persistedCloudGeminiWakeDeliverySchema>;
type PersistedCloudGeminiWakeState = z.output<typeof persistedCloudGeminiWakeStateSchema>;

interface CloudGeminiConfirmRecord {
  scopeKey: string;
  weeklyResetMs: number;
  firstObservedAtMs: number;
  lastObservedAtMs: number;
  count: number;
}

function resolveDeliveryResetMs(rec: PersistedCloudGeminiWakeDelivery): number {
  return typeof rec.weeklyResetMs === "number" && Number.isFinite(rec.weeklyResetMs)
    ? rec.weeklyResetMs
    : rec.weeklyResetBucket * 60_000;
}

function wakeDigest(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 16);
}

function wakeIdentity(snap: CloudGeminiSnapshot, policy: CloudGeminiPolicyConfig) {
  const fingerprint = snap.accountFingerprint?.trim();
  const profile = policy.chromeProfileDir.trim();
  const plan = snap.planLabel ?? "";
  const slotKey = (slot: number | "auto") =>
    wakeDigest(`${profile}|slot:${slot}|plan:${plan}|acct:${fingerprint ?? ""}`);
  return {
    accountKey: fingerprint ? wakeDigest(`account:${fingerprint}`) : undefined,
    slotScopeKey: slotKey(snap.accountSlot ?? policy.accountIndex ?? "auto"),
    slotKey,
  };
}

function migrateSlotScopes(
  state: PersistedCloudGeminiWakeState,
  { accountKey, slotKey }: ReturnType<typeof wakeIdentity>,
): PersistedCloudGeminiWakeState {
  if (!accountKey) return state;
  const legacy = Object.entries(state.deliveries).filter(([, rec]) => !rec.accountKey);
  if (!legacy.length) return state;
  // Old records contain only a digest. Match exactly the supported auto and explicit slots.
  const aliases = new Set([slotKey("auto"), ...Array.from({ length: 10 }, (_, slot) => slotKey(slot))]);
  const matches = legacy.filter(([, rec]) => aliases.has(rec.scopeKey));
  if (!matches.length) return state;
  const deliveries = { ...state.deliveries };
  for (const [key, rec] of matches) deliveries[key] = { ...rec, accountKey };
  return { ...state, deliveries };
}

function findMatchingCycleSummary(
  deliveries: Record<string, PersistedCloudGeminiWakeDelivery>,
  { accountKey, slotScopeKey }: ReturnType<typeof wakeIdentity>,
  targetKey: string,
  weeklyResetMs: number,
): {
  keys: Set<string>;
  anchorResetMs: number;
  totalWakes: number;
  latestClaimedAtMs: number;
  baselineWeeklyUsedPct: number | undefined;
} | "cycle_identity_uncertain" | null {
  const keys = new Set<string>();
  let firstClaimedAtMs = Infinity;
  let anchorResetMs = 0;
  let totalWakes = 0;
  let latestClaimedAtMs = -Infinity;
  let baselineWeeklyUsedPct: number | undefined;
  for (const [key, rec] of Object.entries(deliveries)) {
    if (rec.targetKey !== targetKey) continue;
    const recResetMs = resolveDeliveryResetMs(rec);
    if (Math.abs(weeklyResetMs - recResetMs) > CYCLE_RESET_JITTER_TOLERANCE_MS) continue;
    if (accountKey && rec.accountKey) {
      if (accountKey !== rec.accountKey) continue;
    } else if (rec.scopeKey !== slotScopeKey) {
      // A different slot alone proves neither a distinct account nor shared progress.
      return "cycle_identity_uncertain";
    }
    keys.add(key);
    totalWakes += rec.wakesInCycle;
    if (rec.claimedAtMs < firstClaimedAtMs) {
      firstClaimedAtMs = rec.claimedAtMs;
      anchorResetMs = recResetMs;
    }
    if (rec.claimedAtMs >= latestClaimedAtMs) {
      latestClaimedAtMs = rec.claimedAtMs;
      baselineWeeklyUsedPct = rec.baselineWeeklyUsedPct;
    }
  }
  if (!keys.size) return null;
  return { keys, anchorResetMs, totalWakes, latestClaimedAtMs, baselineWeeklyUsedPct };
}

async function countSafeBacklogJsonFiles(
  rawBacklogDir: string,
  homeOverride?: string,
): Promise<{ ok: true; count: number } | { ok: false }> {
  const validated = await validateSafeChromeProfileDir(rawBacklogDir, homeOverride);
  if (!validated.ok) return { ok: false };
  try {
    const entries = await readdir(validated.canonicalDir, { withFileTypes: true });
    let count = 0;
    for (const entry of entries) {
      if (!entry.name.startsWith(".") && entry.name.endsWith(".json") && entry.isFile()) {
        count += 1;
      }
    }
    return { ok: true, count };
  } catch {
    return { ok: false };
  }
}

const WAKE_WRITE_CHAINS = new Map<string, Promise<void>>();
const WAKE_LATEST_OWNER = new Map<string, symbol>();
const SNAPSHOT_WRITE_CHAINS = new Map<string, Promise<void>>();

async function writePrivateJsonAtomic(filePath: string, data: unknown): Promise<void> {
  const dir = dirname(filePath);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const tmp = join(dir, `.tmp.${process.pid}.${randomBytes(4).toString("hex")}.json`);
  let fh: Awaited<ReturnType<typeof open>> | null = null;
  try {
    fh = await open(tmp, "wx", 0o600);
    await fh.writeFile(`${JSON.stringify(data, null, 2)}\n`, "utf8");
    await fh.chmod(0o600);
    await fh.close();
    fh = null;
    await rename(tmp, filePath);
  } catch (error) {
    if (fh) await fh.close().catch(() => {});
    await rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
}

function enqueueSerializedWrite(
  chains: Map<string, Promise<void>>,
  key: string,
  work: () => Promise<void>,
): Promise<void> {
  const prev = chains.get(key) ?? Promise.resolve();
  const next = prev.catch(() => {}).then(work);
  chains.set(key, next);
  return next.finally(() => {
    if (chains.get(key) === next) chains.delete(key);
  });
}

const qualityBrakeSchema = z
  .object({
    consecutiveDiscards: z.number().int().min(0).optional(),
    paused: z.boolean().optional(),
    pausedUntilIso: z.string().nullable().optional(),
  })
  .strict()
  .refine(
    (d) =>
      d.paused !== undefined ||
      d.consecutiveDiscards !== undefined ||
      d.pausedUntilIso !== undefined,
    "Quality brake file must explicitly declare at least one recognized status field",
  );

import type { ProviderAuthObservation } from "./provider-auth-health";

export interface CloudGeminiCollectorDeps {
  getConfig: () => SmartRouterConfig;
  isSettingsUsable?: () => boolean;
  getPaseo?: () => Paseo | null;
  probeCdp?: (params: {
    chromeProfileDir: string;
    accountIndex?: number;
    homeOverride?: string;
    now?: () => number;
  }) => Promise<CloudGeminiSnapshot>;
  snapshotPath?: string;
  wakeStatePath?: string;
  homeOverride?: string;
  now?: () => number;
  onHealthObserved?: (obs: ProviderAuthObservation, batchId: string) => void;
}

export class CloudGeminiUsageCollector {
  private readonly snapshotPath: string;
  private readonly wakeStatePath: string;
  private readonly resolvedWakeStatePath: string;
  private readonly instanceOwner = Symbol("cloud-gemini-collector");
  private readonly now: () => number;
  private cached: CloudGeminiSnapshot | null = null;
  private lastProbeFinishedAtMs = 0;
  private healthProbeSeq = 0;
  private inFlight: Promise<CloudGeminiSnapshot | null> | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private disposed = false;
  private wakeLoaded = false;
  private wakeState: PersistedCloudGeminiWakeState = {
    version: 1,
    deliveries: {},
    lastWakeAtMsByTarget: {},
  };
  private confirmation: CloudGeminiConfirmRecord | null = null;
  private inFlightWake = false;

  constructor(private readonly deps: CloudGeminiCollectorDeps) {
    this.now = deps.now ?? Date.now;
    const dataDir = resolvePluginDataDir();
    this.snapshotPath = deps.snapshotPath ?? join(dataDir, CLOUD_GEMINI_SNAPSHOT_FILENAME);
    this.wakeStatePath = deps.wakeStatePath ?? join(dataDir, CLOUD_GEMINI_WAKE_STATE_FILENAME);
    this.resolvedWakeStatePath = resolve(this.wakeStatePath);
    WAKE_LATEST_OWNER.set(this.resolvedWakeStatePath, this.instanceOwner);
  }

  private getPolicy(): CloudGeminiPolicyConfig | null {
    if (this.deps.isSettingsUsable && !this.deps.isSettingsUsable()) return null;
    const policy = this.deps.getConfig().policy.cloudGemini;
    return policy?.enabled === true ? policy : null;
  }

  peekSnapshot(): CloudGeminiSnapshot | null {
    return this.cached;
  }

  isEnabled(): boolean {
    return this.getPolicy() !== null;
  }

  onPolicyChanged(): void {
    if (this.disposed) return;
    if (!this.isEnabled()) {
      this.cached = null;
      this.confirmation = null;
      this.lastProbeFinishedAtMs = 0;
      void this.clearSnapshotFile().catch(() => {});
      return;
    }
    this.scheduleBackgroundRefresh(250);
  }

  private clearSnapshotFile(): Promise<void> {
    return enqueueSerializedWrite(SNAPSHOT_WRITE_CHAINS, resolve(this.snapshotPath), async () => {
      if (this.disposed || this.isEnabled()) return;
      await rm(this.snapshotPath, { force: true }).catch(() => {});
    });
  }

  private refreshTtlMs(policy: CloudGeminiPolicyConfig): number {
    return Math.max(5, policy.refreshIntervalMinutes) * 60_000;
  }

  isStale(nowMs = this.now()): boolean {
    const policy = this.getPolicy();
    if (!policy) return false;
    if (!this.cached || this.lastProbeFinishedAtMs <= 0) return true;
    const ttl =
      this.cached.status === "available"
        ? this.refreshTtlMs(policy)
        : Math.min(DEFAULT_ERROR_BACKOFF_MS, this.refreshTtlMs(policy));
    return nowMs - this.lastProbeFinishedAtMs >= ttl;
  }

  start(): void {
    if (this.disposed || this.timer) return;
    this.timer = setInterval(() => {
      if (this.disposed) return;
      if (this.isEnabled() && this.isStale()) {
        void this.refresh({ force: false }).catch(() => {});
      }
    }, 60_000);
    this.timer.unref?.();
    if (this.isEnabled()) {
      this.scheduleBackgroundRefresh(1_500);
    }
  }

  scheduleBackgroundRefresh(delayMs = 200): void {
    if (this.disposed || !this.isEnabled()) return;
    if (this.inFlight || !this.isStale()) return;
    const t = setTimeout(() => {
      if (!this.disposed && this.isEnabled() && this.isStale()) {
        void this.refresh({ force: false }).catch(() => {});
      }
    }, Math.max(0, delayMs));
    t.unref?.();
  }

  async refresh(options?: { force?: boolean }): Promise<CloudGeminiSnapshot | null> {
    if (this.disposed) return null;
    const policy = this.getPolicy();
    if (!policy) {
      this.cached = null;
      this.confirmation = null;
      return null;
    }
    if (!options?.force && this.cached && !this.isStale()) {
      return this.cached;
    }
    if (this.inFlight) return this.inFlight;

    const run = (async () => {
      const probeFn = this.deps.probeCdp ?? probeCloudGeminiViaCdp;
      const snap = await probeFn({
        chromeProfileDir: policy.chromeProfileDir,
        accountIndex: policy.accountIndex,
        homeOverride: this.deps.homeOverride,
        now: this.now,
      });
      const latestPolicy = this.getPolicy();
      if (this.disposed || !latestPolicy) {
        this.cached = null;
        this.confirmation = null;
        return null;
      }
      this.cached = snap;
      this.lastProbeFinishedAtMs = this.now();
      this.healthProbeSeq += 1;
      if (this.deps.onHealthObserved) {
        const obsStatus =
          snap.status === "available"
            ? "ok"
            : snap.status === "unauthenticated"
              ? "auth_failed"
              : "unknown";
        try {
          this.deps.onHealthObserved(
            {
              slotKey: CLOUD_GEMINI_USAGE_SOURCE_ID,
              family: "google",
              status: obsStatus,
              problemKind: snap.status === "unauthenticated" ? "unauthenticated" : null,
              lowBalance: false,
              fresh: obsStatus === "ok" || obsStatus === "auth_failed",
              observedAtIso: snap.observedAt || new Date(this.lastProbeFinishedAtMs).toISOString(),
            },
            `cg-${this.healthProbeSeq}`,
          );
        } catch {
          // Never interrupt Cloud Gemini snapshot persistence.
        }
      }
      await this.persistSnapshot(snap).catch(() => {});
      if (this.disposed || !this.getPolicy()) return null;
      await this.evaluateExpiringWake(snap, latestPolicy).catch(() => {});
      return snap;
    })().finally(() => {
      if (this.inFlight === run) this.inFlight = null;
    });
    this.inFlight = run;
    return run;
  }

  private persistSnapshot(snap: CloudGeminiSnapshot): Promise<void> {
    return enqueueSerializedWrite(SNAPSHOT_WRITE_CHAINS, resolve(this.snapshotPath), async () => {
      if (this.disposed || !this.isEnabled()) return;
      await writePrivateJsonAtomic(this.snapshotPath, snap);
    });
  }

  private async ensureWakeStateLoaded(): Promise<boolean> {
    if (this.wakeLoaded) return true;
    const readRes = await readRegularNonSymlinkFileDetailed(this.wakeStatePath);
    if (readRes.kind === "missing") {
      this.wakeLoaded = true;
      return true;
    }
    if (readRes.kind !== "ok") {
      return false;
    }
    try {
      const parsed = persistedCloudGeminiWakeStateSchema.safeParse(JSON.parse(readRes.content));
      if (!parsed.success) return false;
      this.wakeState = parsed.data;
      this.wakeLoaded = true;
      return true;
    } catch {
      return false;
    }
  }

  private async persistWakeState(stateToWrite: PersistedCloudGeminiWakeState = this.wakeState): Promise<boolean> {
    const owner = this.instanceOwner;
    const key = this.resolvedWakeStatePath;
    const payload: PersistedCloudGeminiWakeState = {
      ...stateToWrite,
      updatedAt: new Date(this.now()).toISOString(),
    };
    let committed = false;
    await enqueueSerializedWrite(WAKE_WRITE_CHAINS, key, async () => {
      if (this.disposed || WAKE_LATEST_OWNER.get(key) !== owner) return;
      await writePrivateJsonAtomic(this.wakeStatePath, payload);
      committed = true;
    });
    return committed;
  }

  private async isQualityBrakeTripped(nowMs: number): Promise<boolean> {
    const brakePath = this.deps.getConfig().recovery.quotaRebound.qualityBrakePath?.trim();
    if (!brakePath) return false;
    // Match quota-rebound's fail-closed contract: whenever a quality-brake path is configured,
    // missing, unreadable, malformed, or empty files trip the brake conservatively.
    const expanded = expandHomePath(brakePath, this.deps.homeOverride);
    const readRes = await readRegularNonSymlinkFileDetailed(expanded);
    if (readRes.kind !== "ok") return true;
    try {
      const parsed = qualityBrakeSchema.safeParse(JSON.parse(readRes.content));
      if (!parsed.success) return true;
      if (parsed.data.paused === true) return true;
      if ((parsed.data.consecutiveDiscards ?? 0) >= 2) return true;
      if (parsed.data.pausedUntilIso) {
        const untilMs = Date.parse(parsed.data.pausedUntilIso);
        if (!Number.isFinite(untilMs) || untilMs > nowMs) return true;
      }
      return false;
    } catch {
      return true;
    }
  }

  private async resolveWakeTargetBot(
    paseo: Paseo,
    wake: NonNullable<CloudGeminiPolicyConfig["expiringWake"]>,
  ): Promise<{ agent: ListedAgent; targetKey: string } | null> {
    const config = this.deps.getConfig();
    const selfServerId =
      (await paseo.hosts
        ?.list?.()
        .then((res) => res.self?.serverId ?? null)
        .catch(() => null)) ?? null;

    const hasExplicitWakeTarget = Boolean(wake.targetAgentId || wake.targetBotMatch);
    const fallbackTarget = hasExplicitWakeTarget
      ? undefined
      : config.recovery.quotaRebound.managerTargets[0];
    const targetServerId = wake.targetServerId ?? fallbackTarget?.serverId;
    if (targetServerId && (!selfServerId || targetServerId !== selfServerId)) {
      return null;
    }
    const targetAgentId = hasExplicitWakeTarget ? wake.targetAgentId : fallbackTarget?.agentId;
    if (targetAgentId) {
      const refreshed = await paseo.agents.ref(targetAgentId).refresh().catch(() => null);
      const agent = refreshed?.agent as ListedAgent | undefined;
      if (!agent || !isLiveBotChat(agent) || isHiddenHelperAgent(agent) || !residentBot(agent)) {
        return null;
      }
      return { agent, targetKey: `agent:${agent.id}` };
    }

    const needle = (hasExplicitWakeTarget ? wake.targetBotMatch : fallbackTarget?.botMatch)
      ?.trim()
      .toLowerCase();
    if (!needle) return null;
    let cursor: string | undefined;
    const matches: Array<{ agent: ListedAgent; groupKey: string }> = [];
    for (let pageIdx = 0; pageIdx < MAX_AGENT_LIST_PAGES; pageIdx += 1) {
      const page = await paseo.agents
        .list({
          includeBackground: true,
          sort: [{ key: "created_at", direction: "desc" }],
          page: { limit: 200, ...(cursor ? { cursor } : {}) },
        })
        .catch(() => null);
      if (!page) return null;
      for (const entry of page.entries) {
        const agent = entry.agent;
        if (!isLiveBotChat(agent) || isHiddenHelperAgent(agent)) continue;
        const bot = residentBot(agent);
        if (!bot) continue;
        const displayName = botDisplayName(bot, {
          agentTitle: agent.title,
          workspaceTitle: entry.project?.workspaceName,
        });
        if (
          displayName.toLowerCase().includes(needle) ||
          (agent.title ?? "").toLowerCase().includes(needle)
        ) {
          const groupKey =
            bot.source === "personal-assistants" ? `pa:${agent.id}` : botGroupKey(bot);
          matches.push({ agent, groupKey });
        }
      }
      if (!page.pageInfo?.hasMore) break;
      if (!page.pageInfo.nextCursor) return null;
      cursor = page.pageInfo.nextCursor;
    }
    if (matches.length === 0 || new Set(matches.map((m) => m.groupKey)).size !== 1) return null;
    const chosen = matches[0]!.agent;
    return { agent: chosen, targetKey: `agent:${chosen.id}` };
  }

  /**
   * Evaluates a newly captured raw CDP reading for expiring Cloud Gemini weekly surplus.
   * Requires two consecutive distinct fresh readings (>= 60s apart) on the same account/cycle,
   * healthy 5h headroom, open quality brake, idle resident Bot, and crash-safe persisted dedupe.
   */
  async evaluateExpiringWake(
    snap: CloudGeminiSnapshot,
    policy: CloudGeminiPolicyConfig,
  ): Promise<{ woken: boolean; reason: string }> {
    const wake = policy.expiringWake;
    if (!wake?.enabled) {
      this.confirmation = null;
      return { woken: false, reason: "wake_disabled" };
    }
    if (snap.status !== "available" || !snap.weekly || !snap.weekly.resetsAt) {
      this.confirmation = null;
      return { woken: false, reason: "quota_unavailable" };
    }

    const nowMs = this.now();
    const observedMs = Date.parse(snap.observedAt);
    const weeklyResetMs = Date.parse(snap.weekly.resetsAt);
    if (!Number.isFinite(observedMs) || !Number.isFinite(weeklyResetMs) || weeklyResetMs <= nowMs) {
      this.confirmation = null;
      return { woken: false, reason: "invalid_timestamps" };
    }

    const hoursToReset = (weeklyResetMs - nowMs) / 3_600_000;
    const weeklyRemPct = snap.weekly.remainingPct;
    if (!snap.fiveHourly) {
      this.confirmation = null;
      return { woken: false, reason: "session_window_missing" };
    }
    const sessionUsedPct = snap.fiveHourly.usedPct;

    if (
      hoursToReset > wake.expiringWindowHours ||
      weeklyRemPct < wake.minWeeklyRemainingPct ||
      sessionUsedPct > wake.maxSessionUsedPct
    ) {
      this.confirmation = null;
      return { woken: false, reason: "threshold_not_met" };
    }

    const identity = wakeIdentity(snap, policy);
    const scopeKey = identity.accountKey ?? identity.slotScopeKey;

    const prev = this.confirmation;
    if (
      !prev ||
      prev.scopeKey !== scopeKey ||
      Math.abs(weeklyResetMs - prev.weeklyResetMs) > CYCLE_RESET_JITTER_TOLERANCE_MS
    ) {
      this.confirmation = {
        scopeKey,
        weeklyResetMs,
        firstObservedAtMs: observedMs,
        lastObservedAtMs: observedMs,
        count: 1,
      };
      return { woken: false, reason: "awaiting_second_reading" };
    }

    if (observedMs <= prev.lastObservedAtMs) {
      return { woken: false, reason: "duplicate_observation" };
    }

    const nextCount =
      observedMs - prev.firstObservedAtMs >= MIN_CONFIRMATION_GAP_MS ? prev.count + 1 : prev.count;
    this.confirmation = {
      ...prev,
      lastObservedAtMs: observedMs,
      count: nextCount,
    };
    if (nextCount < 2) {
      return { woken: false, reason: "confirmation_gap_too_short" };
    }

    if (this.inFlightWake) return { woken: false, reason: "wake_in_flight" };
    const paseo = this.deps.getPaseo?.() ?? null;
    if (!paseo) return { woken: false, reason: "paseo_unavailable" };

    this.inFlightWake = true;
    try {
      if (!(await this.ensureWakeStateLoaded())) {
        return { woken: false, reason: "wake_state_unreadable" };
      }
      if (await this.isQualityBrakeTripped(nowMs)) {
        return { woken: false, reason: "quality_brake_tripped" };
      }

      const resolvedTarget = await this.resolveWakeTargetBot(paseo, wake);
      if (!resolvedTarget) {
        return { woken: false, reason: "target_not_found" };
      }
      const { agent: botAgent, targetKey } = resolvedTarget;
      // Only wake a Manager that is not executing a turn (ignoring control-plane waitingOn/backgroundWork).
      if (isManagerTurnExecuting(botAgent)) {
        return { woken: false, reason: "target_busy" };
      }

      const cooldownMs = wake.cooldownMinutes * 60_000;
      const lastWakeAt = this.wakeState.lastWakeAtMsByTarget[targetKey] ?? 0;
      if (nowMs - lastWakeAt < cooldownMs) {
        return { woken: false, reason: "cooldown_active" };
      }

      // Live backlog gate never mutates persisted cycle state so draining backlog unlocks waking cleanly.
      if (wake.backlogDir) {
        const backlog = await countSafeBacklogJsonFiles(wake.backlogDir, this.deps.homeOverride);
        if (!backlog.ok) {
          return { woken: false, reason: "backlog_unreadable" };
        }
        if (backlog.count > wake.maxPendingBacklog) {
          return { woken: false, reason: "backlog_saturated" };
        }
      }

      // Bind proven legacy scopes even when the cap prevents a new claim this week.
      const migrated = migrateSlotScopes(this.wakeState, identity);
      if (migrated !== this.wakeState) {
        if (!(await this.persistWakeState(migrated).catch(() => false))) {
          return { woken: false, reason: "persist_aborted" };
        }
        this.wakeState = migrated;
      }
      const matched = findMatchingCycleSummary(
        this.wakeState.deliveries,
        identity,
        targetKey,
        weeklyResetMs,
      );
      if (matched === "cycle_identity_uncertain") return { woken: false, reason: matched };
      const maxWakes = wake.maxWakesPerCycle ?? 1;
      if (matched && matched.totalWakes >= maxWakes) {
        return { woken: false, reason: "cycle_wake_cap_reached" };
      }
      if (matched && nowMs - matched.latestClaimedAtMs < cooldownMs) {
        return { woken: false, reason: "cycle_cooldown_active" };
      }
      const minDeltaPp = wake.minProgressDeltaPp ?? 1;
      if (matched && matched.totalWakes >= 1) {
        const observedDeltaBp =
          matched.baselineWeeklyUsedPct === undefined
            ? Number.NEGATIVE_INFINITY
            : Math.round(snap.weekly.usedPct * 100) - Math.round(matched.baselineWeeklyUsedPct * 100);
        if (observedDeltaBp < Math.round(minDeltaPp * 100)) {
          return { woken: false, reason: "no_progress_suppressed" };
        }
      }

      // Preserve the original cycle reset anchor so repeated jitter never random-walks into a new cycle.
      const anchorResetMs = matched?.anchorResetMs ?? weeklyResetMs;
      const weeklyResetBucket = Math.round(anchorResetMs / 60_000);
      const cycleKey = `${scopeKey}:${weeklyResetBucket}:${targetKey}`;
      const nextWakesInCycle = (matched?.totalWakes ?? 0) + 1;
      const digest = wakeDigest(`${cycleKey}:wake:${nextWakesInCycle}`);
      const messageId = `smart-router:cloud-gemini-wake:${digest}`;

      // Stage and persist claimed delivery BEFORE mutating in-memory state or sending so write
      // errors (e.g. ENOSPC) never lock out future wakes and crashes never double-wake.
      if (this.disposed || !this.getPolicy()?.expiringWake?.enabled) {
        return { woken: false, reason: "wake_disabled" };
      }
      const nextDeliveries: Record<string, PersistedCloudGeminiWakeDelivery> = {};
      for (const [k, rec] of Object.entries(this.wakeState.deliveries)) {
        if (!matched?.keys.has(k) && nowMs - rec.claimedAtMs <= 14 * 24 * 3_600_000) {
          nextDeliveries[k] = rec;
        }
      }
      nextDeliveries[cycleKey] = {
        scopeKey: identity.slotScopeKey,
        accountKey: identity.accountKey,
        weeklyResetBucket,
        weeklyResetMs: anchorResetMs,
        targetKey,
        status: "claimed",
        messageId,
        claimedAtMs: nowMs,
        wakesInCycle: nextWakesInCycle,
        baselineWeeklyUsedPct: snap.weekly.usedPct,
      };
      const nextState: PersistedCloudGeminiWakeState = {
        version: this.wakeState.version,
        deliveries: nextDeliveries,
        lastWakeAtMsByTarget: {
          ...this.wakeState.lastWakeAtMsByTarget,
          [targetKey]: nowMs,
        },
      };
      const persisted = await this.persistWakeState(nextState).catch(() => false);
      if (!persisted || this.disposed || !this.getPolicy()?.expiringWake?.enabled) {
        return { woken: false, reason: "persist_aborted" };
      }
      this.wakeState = nextState;

      const fiveHourLine =
        snap.fiveHourly !== null
          ? `5h 窗口已用 ${Math.round(snap.fiveHourly.usedPct)}%（剩余 ${Math.round(snap.fiveHourly.remainingPct)}%）`
          : "5h 窗口未返回";
      const prompt = [
        `[云端 Gemini 临期余量提醒 · 本周期第 ${nextWakesInCycle}/${maxWakes} 次] 检测到云端消费版 Gemini（gemini.google.com）周额度即将重置且仍有充裕余量（已通过两次独立实机采样确认）。`,
        "",
        `- 周额度：剩余 ${Math.round(weeklyRemPct)}%（已用 ${Math.round(snap.weekly.usedPct)}%，重置时间 ${snap.weekly.resetsAt}，距重置约 ${hoursToReset.toFixed(1)} 小时）`,
        `- 短窗状态：${fiveHourLine}`,
        "",
        "请评估当前目标锚定待办中，是否有适合交给云端 Gemini 重型能力的高价值公开任务（例如 Deep Research 深研、Carbon/Neon 高思考红队、App 录屏多模态审片或 Gemini Omni 创意视频样片；避免囤积低消耗纯文本搜索摘要）：",
        "1. 如有合适公开任务，按脱敏规范执行或入队，严禁夹带任何私钥、账号余额、个人隐私笔记或未公开内部源码路径。",
        "2. 如当前无合格高价值公开任务或触发质量刹车，直接保持静默且无需向用户播报（本周期已达提醒上限或无有效配额进展时路由器将自动停止重复提醒）。",
      ].join("\n");

      try {
        await paseo.agents.ref(botAgent.id).send(prompt, {
          activeTurnBehavior: "queue",
          messageId,
        });
        this.wakeState.deliveries[cycleKey] = {
          ...this.wakeState.deliveries[cycleKey]!,
          status: "confirmed",
          confirmedAtMs: this.now(),
        };
        await this.persistWakeState().catch(() => {});
        return { woken: true, reason: "sent" };
      } catch {
        this.wakeState.deliveries[cycleKey] = {
          ...this.wakeState.deliveries[cycleKey]!,
          status: "uncertain",
        };
        await this.persistWakeState().catch(() => {});
        return { woken: false, reason: "send_failed" };
      }
    } finally {
      this.inFlightWake = false;
    }
  }

  dispose(): void {
    this.disposed = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}
