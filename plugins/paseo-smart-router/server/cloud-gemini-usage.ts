import { createHash, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, realpath, rename, rm } from "node:fs/promises";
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
import { isAgentBusyForIdlePump } from "../shared/quota-rebound";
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
const DEFAULT_ERROR_BACKOFF_MS = 5 * 60_000;
const MIN_CONFIRMATION_GAP_MS = 60_000;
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
  errorMessage: z.string().nullable().default(null),
});

export type CloudGeminiGraphqlParseResult =
  | {
      kind: "ok";
      planLabel: string | null;
      fiveHourly: CloudGeminiWindow | null;
      weekly: CloudGeminiWindow | null;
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

  return {
    kind: "ok",
    planLabel,
    fiveHourly,
    weekly,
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

  let st;
  try {
    st = await lstat(absTarget);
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
    return { ok: false, reason: "Chrome profile directory must be a real non-symlink directory." };
  }
  const uid = typeof process.getuid === "function" ? process.getuid() : null;
  if (uid !== null && st.uid !== uid) {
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
      onLateResult?: (result: Record<string, unknown>) => void;
    }
  >();
  private readonly lateHandlers = new Map<number, (result: Record<string, unknown>) => void>();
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
              late(msg.result);
            } catch {
            }
          }
        }
      });
    });
  }

  send(
    method: string,
    params: Record<string, unknown>,
    options?: {
      sessionId?: string;
      timeoutMs?: number;
      onLateResult?: (result: Record<string, unknown>) => void;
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

function buildGeminiEvaluateExpression(explicitSlot: number | undefined): string {
  const slotsJson = JSON.stringify(
    explicitSlot !== undefined ? [explicitSlot] : [null, 1, 2, 3],
  );
  const sigJson = JSON.stringify(GEMINI_USAGE_QUERY_SIGNATURE);
  const varsJson = JSON.stringify(GEMINI_USAGE_QUERY_VARIABLES);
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
    for (const slot of slots) {
      const prefix = slot === null ? "" : "/u/" + slot;
      const url = prefix + "/_/BardChatUi/graphql/schemas/GEMINI_WEB_GRAPHQL/executeQuery?query_signature=" +
        encodeURIComponent(sig) + "&variables=" + encodeURIComponent(vars);
      try {
        const res = await fetch(url, {
          credentials: "include",
          headers: { Accept: "application/json" }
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
        return { origin, href, attempts, error: String(err && err.message ? err.message : err) };
      }
    }
    return { origin, href, attempts };
  })()`;
}

export async function probeCloudGeminiViaCdp(params: {
  chromeProfileDir: string;
  accountIndex?: number;
  homeOverride?: string;
  now?: () => number;
}): Promise<CloudGeminiSnapshot> {
  const nowFn = params.now ?? Date.now;
  const makeSnap = (
    status: CloudGeminiProbeStatus,
    patch?: Partial<Omit<CloudGeminiSnapshot, "version" | "status" | "observedAt">>,
  ): CloudGeminiSnapshot => ({
    version: 1,
    status,
    observedAt: new Date(nowFn()).toISOString(),
    planLabel: patch?.planLabel ?? null,
    fiveHourly: patch?.fiveHourly ?? null,
    weekly: patch?.weekly ?? null,
    accountSlot: patch?.accountSlot ?? null,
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

  const closeTargetBestEffort = async (targetId: string) => {
    try {
      await cdp.send("Target.closeTarget", { targetId }, { timeoutMs: CDP_CLOSE_TIMEOUT_MS });
    } catch {
    }
  };

  try {
    await cdp.connect(portRes.wsUrl, CDP_CONNECT_TIMEOUT_MS);

    const createRes = await cdp.send(
      "Target.createTarget",
      { url: GEMINI_PROBE_ENTRY_URL, background: true },
      {
        timeoutMs: CDP_CREATE_TIMEOUT_MS,
        onLateResult: (late) => {
          const lateId = typeof late.targetId === "string" ? late.targetId : null;
          if (lateId && abortedOrTimedOut) {
            void closeTargetBestEffort(lateId);
          }
        },
      },
    );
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
        expression: buildGeminiEvaluateExpression(params.accountIndex),
        awaitPromise: true,
        returnByValue: true,
      },
      { sessionId, timeoutMs: CDP_EVAL_TIMEOUT_MS },
    );
    const evaluated = asObject(asObject(evalRes.result).value) as unknown as EvaluatedGeminiFetchResponse;
    if (!evaluated || !Array.isArray(evaluated.attempts) || evaluated.attempts.length === 0) {
      return makeSnap("error", {
        errorMessage: evaluated?.error || "Gemini 网页配额请求未返回结果。",
      });
    }

    let sawAuthDenied = false;
    let sawNoWindows = false;
    let sawSchemaDrift = false;
    for (const attempt of evaluated.attempts) {
      if (/google\.com\/sorry/i.test(attempt.url)) {
        return makeSnap("verification_required", {
          errorMessage: "Google 需要人机验证，请打开 gemini.google.com/usage 完成后刷新。",
        });
      }
      if (/accounts\.google\.com/i.test(attempt.url) || attempt.status === 401 || attempt.status === 403) {
        sawAuthDenied = true;
        continue;
      }
      if (attempt.status === 429) {
        return makeSnap("rate_limited", {
          errorMessage: "Gemini 网页配额查询触发限流（HTTP 429）。",
        });
      }
      if (attempt.status >= 500 || attempt.status !== 200) {
        return makeSnap("error", {
          errorMessage: `Gemini 网页配额接口返回 HTTP ${attempt.status}。`,
        });
      }

      const parsed = parseCloudGeminiGraphqlResponse(attempt.bodyText);
      if (parsed.kind === "ok") {
        return makeSnap("available", {
          planLabel: parsed.planLabel,
          fiveHourly: parsed.fiveHourly,
          weekly: parsed.weekly,
          accountSlot: attempt.slot,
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
        errorMessage: "Gemini 网页配额响应结构已变化，暂无法解析（不会伪造 0%）。",
      });
    }
    if (sawNoWindows) {
      return makeSnap("unauthenticated", {
        errorMessage: "当前 Google 账号未返回 Gemini 5h/周额度窗口。",
      });
    }
    if (sawAuthDenied) {
      return makeSnap("unauthenticated", {
        errorMessage: "Chrome 中的 Google Gemini 尚未登录或登录已失效。",
      });
    }
    return makeSnap("error", { errorMessage: "无法读取 Cloud Gemini 配额。" });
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
    }
    cdp.close();
  }
}

const persistedCloudGeminiWakeStateSchema = z.object({
  version: z.literal(1),
  deliveries: z
    .record(
      z.string(),
      z.object({
        scopeKey: z.string(),
        weeklyResetBucket: z.number().int(),
        targetKey: z.string(),
        status: z.enum(["claimed", "confirmed", "uncertain"]),
        messageId: z.string(),
        claimedAtMs: z.number(),
        confirmedAtMs: z.number().optional(),
      }),
    )
    .default({}),
  lastWakeAtMsByTarget: z.record(z.string(), z.number()).default({}),
  updatedAt: z.string().optional(),
});

type PersistedCloudGeminiWakeState = z.output<typeof persistedCloudGeminiWakeStateSchema>;

interface CloudGeminiConfirmRecord {
  scopeKey: string;
  weeklyResetBucket: number;
  firstObservedAtMs: number;
  lastObservedAtMs: number;
  count: number;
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
  .strict();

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
}

export class CloudGeminiUsageCollector {
  private readonly snapshotPath: string;
  private readonly wakeStatePath: string;
  private readonly resolvedWakeStatePath: string;
  private readonly instanceOwner = Symbol("cloud-gemini-collector");
  private readonly now: () => number;
  private cached: CloudGeminiSnapshot | null = null;
  private lastProbeFinishedAtMs = 0;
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
      if (this.disposed) return null;
      this.cached = snap;
      this.lastProbeFinishedAtMs = this.now();
      await this.persistSnapshot(snap).catch(() => {});
      await this.evaluateExpiringWake(snap, policy).catch(() => {});
      return snap;
    })().finally(() => {
      if (this.inFlight === run) this.inFlight = null;
    });
    this.inFlight = run;
    return run;
  }

  private persistSnapshot(snap: CloudGeminiSnapshot): Promise<void> {
    return enqueueSerializedWrite(SNAPSHOT_WRITE_CHAINS, resolve(this.snapshotPath), async () => {
      if (this.disposed) return;
      await writePrivateJsonAtomic(this.snapshotPath, snap);
    });
  }

  private async ensureWakeStateLoaded(): Promise<void> {
    if (this.wakeLoaded) return;
    this.wakeLoaded = true;
    const readRes = await readRegularNonSymlinkFileDetailed(this.wakeStatePath);
    if (readRes.kind !== "ok") return;
    try {
      const parsed = persistedCloudGeminiWakeStateSchema.safeParse(JSON.parse(readRes.content));
      if (parsed.success) {
        this.wakeState = parsed.data;
      }
    } catch {
    }
  }

  private async persistWakeState(): Promise<void> {
    const owner = this.instanceOwner;
    const key = this.resolvedWakeStatePath;
    const payload: PersistedCloudGeminiWakeState = {
      ...this.wakeState,
      updatedAt: new Date(this.now()).toISOString(),
    };
    await enqueueSerializedWrite(WAKE_WRITE_CHAINS, key, async () => {
      if (this.disposed || WAKE_LATEST_OWNER.get(key) !== owner) return;
      await writePrivateJsonAtomic(this.wakeStatePath, payload);
    });
  }

  private async isQualityBrakeTripped(nowMs: number): Promise<boolean> {
    const brakePath = this.deps.getConfig().recovery.quotaRebound.qualityBrakePath?.trim();
    if (!brakePath) return false;
    const expanded = expandHomePath(brakePath, this.deps.homeOverride);
    const readRes = await readRegularNonSymlinkFileDetailed(expanded);
    if (readRes.kind === "missing") return false;
    if (readRes.kind !== "ok") return true;
    try {
      const parsed = qualityBrakeSchema.safeParse(JSON.parse(readRes.content));
      if (!parsed.success) return true;
      if (parsed.data.paused === true) return true;
      if ((parsed.data.consecutiveDiscards ?? 0) >= 2) return true;
      if (parsed.data.pausedUntilIso) {
        const untilMs = Date.parse(parsed.data.pausedUntilIso);
        if (Number.isFinite(untilMs) && untilMs > nowMs) return true;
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

    const fallbackTarget = config.recovery.quotaRebound.managerTargets[0];
    const targetServerId = wake.targetServerId ?? fallbackTarget?.serverId;
    if (targetServerId && (!selfServerId || targetServerId !== selfServerId)) {
      return null;
    }
    const targetAgentId = wake.targetAgentId ?? fallbackTarget?.agentId;
    if (targetAgentId) {
      const refreshed = await paseo.agents.ref(targetAgentId).refresh().catch(() => null);
      const agent = refreshed?.agent as ListedAgent | undefined;
      if (!agent || !isLiveBotChat(agent) || isHiddenHelperAgent(agent) || !residentBot(agent)) {
        return null;
      }
      return { agent, targetKey: `agent:${agent.id}` };
    }

    const needle = (wake.targetBotMatch ?? fallbackTarget?.botMatch ?? "").trim().toLowerCase();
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
    const sessionUsedPct = snap.fiveHourly?.usedPct ?? null;

    if (
      hoursToReset > wake.expiringWindowHours ||
      weeklyRemPct < wake.minWeeklyRemainingPct ||
      (sessionUsedPct !== null && sessionUsedPct > wake.maxSessionUsedPct)
    ) {
      this.confirmation = null;
      return { woken: false, reason: "threshold_not_met" };
    }

    const scopeKey = createHash("sha256")
      .update(`${policy.chromeProfileDir.trim()}|slot:${snap.accountSlot ?? policy.accountIndex ?? "auto"}`)
      .digest("hex")
      .slice(0, 16);
    const weeklyResetBucket = Math.round(weeklyResetMs / 60_000);

    const prev = this.confirmation;
    if (
      !prev ||
      prev.scopeKey !== scopeKey ||
      prev.weeklyResetBucket !== weeklyResetBucket
    ) {
      this.confirmation = {
        scopeKey,
        weeklyResetBucket,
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
      await this.ensureWakeStateLoaded();
      if (await this.isQualityBrakeTripped(nowMs)) {
        return { woken: false, reason: "quality_brake_tripped" };
      }

      const resolvedTarget = await this.resolveWakeTargetBot(paseo, wake);
      if (!resolvedTarget) {
        return { woken: false, reason: "target_not_found" };
      }
      const { agent: botAgent, targetKey } = resolvedTarget;
      // Only wake an idle Manager (ignoring waitingOn subscriptions on unrelated workers).
      if (isAgentBusyForIdlePump({ ...botAgent, waitingOn: 0, localWaitingOn: 0 })) {
        return { woken: false, reason: "target_busy" };
      }

      const cooldownMs = wake.cooldownMinutes * 60_000;
      const lastWakeAt = this.wakeState.lastWakeAtMsByTarget[targetKey] ?? 0;
      if (nowMs - lastWakeAt < cooldownMs) {
        return { woken: false, reason: "cooldown_active" };
      }

      const cycleKey = `${scopeKey}:${weeklyResetBucket}:${targetKey}`;
      const existing = this.wakeState.deliveries[cycleKey];
      if (existing && nowMs - existing.claimedAtMs < cooldownMs) {
        return { woken: false, reason: "cycle_cooldown_active" };
      }

      const digest = createHash("sha256")
        .update(`${cycleKey}:${Math.floor(nowMs / cooldownMs)}`)
        .digest("hex")
        .slice(0, 16);
      const messageId = `smart-router:cloud-gemini-wake:${digest}`;

      // Persist claimed delivery BEFORE sending so crashes never double-wake.
      this.wakeState.deliveries[cycleKey] = {
        scopeKey,
        weeklyResetBucket,
        targetKey,
        status: "claimed",
        messageId,
        claimedAtMs: nowMs,
      };
      this.wakeState.lastWakeAtMsByTarget[targetKey] = nowMs;
      // Prune entries older than 14 days.
      for (const [k, rec] of Object.entries(this.wakeState.deliveries)) {
        if (nowMs - rec.claimedAtMs > 14 * 24 * 3_600_000) {
          delete this.wakeState.deliveries[k];
        }
      }
      await this.persistWakeState();

      const fiveHourLine =
        snap.fiveHourly !== null
          ? `5h 窗口已用 ${Math.round(snap.fiveHourly.usedPct)}%（剩余 ${Math.round(snap.fiveHourly.remainingPct)}%）`
          : "5h 窗口未返回";
      const prompt = [
        "[云端 Gemini 临期余量提醒] 检测到云端消费版 Gemini（gemini.google.com）周额度即将重置且仍有充裕余量（已通过两次独立实机采样确认）。",
        "",
        `- 周额度：剩余 ${Math.round(weeklyRemPct)}%（已用 ${Math.round(snap.weekly.usedPct)}%，重置时间 ${snap.weekly.resetsAt}，距重置约 ${hoursToReset.toFixed(1)} 小时）`,
        `- 短窗状态：${fiveHourLine}`,
        "",
        "请评估当前目标锚定待办中，是否有适合交给云端 Gemini 公开异步队列的高价值任务（例如长视频多模态拆解、宽谱公开深研、跨环境公开核查或公开雷达）：",
        "1. 如有合适公开任务，按脱敏规范将任务入队或派发执行，严禁夹带任何私钥、账号余额、个人隐私笔记或未公开内部源码路径。",
        "2. 如当前无合格高价值公开任务或触发质量刹车，直接保持静默不入队，也无需向用户播报。",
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
