/**
 * Temporary read-only Paseo usage source for DeepSeek official API balances.
 * Remove once upstream Oh My Pi (`omp usage --json`) reports DeepSeek balances and Paseo
 * adds ISO currency support to `UsageBalance`.
 */
import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import {
  unavailable,
  type UsageAccount,
  type UsageBalance,
  type UsageDetail,
  type UsageReport,
  type UsageScope,
  type UsageSourceRegistration,
  type UsageWindow,
} from "@getpaseo/plugin/server/usage";
import { z } from "zod";
import { ISOLATED_ACCOUNTS_ROOT_DIR, inferBaseFamilyFromId } from "../shared/provider-family";

export const DEEPSEEK_USAGE_SOURCE_ID = "smart-router-deepseek";

const DEEPSEEK_BALANCE_ENDPOINT = "https://api.deepseek.com/user/balance";
const DEEPSEEK_ENV_VAR = "DEEPSEEK_API_KEY";
const DEEPSEEK_DIR_NAME = "deepseek";
const DEEPSEEK_CREDENTIAL_FILE = "credentials.json";
const DISPLAY_CREDENTIAL_DIR = `~/.ai-accounts/${DEEPSEEK_DIR_NAME}`;
const DISPLAY_CREDENTIAL_PATH = `${DISPLAY_CREDENTIAL_DIR}/${DEEPSEEK_CREDENTIAL_FILE}`;

const DEFAULT_CACHE_TTL_MS = 15 * 60_000;
const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_CREDENTIAL_BYTES = 16 * 1024;
const MAX_RESPONSE_BYTES = 64 * 1024;
const MAX_BALANCE_INFOS = 16;

const MIN_RETRY_AFTER_MS = 60_000;
const MAX_RETRY_AFTER_MS = 3_600_000;
const DEFAULT_RETRY_AFTER_MS = 5 * 60_000;

const DECIMAL_PATTERN = /^-?\d+(?:\.\d+)?$/;
const ISO_CURRENCY_PATTERN = /^[A-Z]{3}$/;

const API_KEY_INVALID_CHAR_PATTERN = /[\s\u0000-\u001f\u007f]/u;

export const deepSeekInputSchema = z.discriminatedUnion("store", [
  z.strictObject({ store: z.literal("env") }),
  z.strictObject({ store: z.literal("file") }),
]);

type DeepSeekInput = z.infer<typeof deepSeekInputSchema>;

const credentialsFileSchema = z.object({
  apiKey: z.string().trim().min(1),
  label: z.string().trim().min(1).max(64).optional(),
});

const rawBalanceInfoSchema = z.object({
  currency: z.string(),
  total_balance: z.union([z.string(), z.number()]),
  granted_balance: z.union([z.string(), z.number()]).optional(),
  topped_up_balance: z.union([z.string(), z.number()]).optional(),
});

const rawBalanceResponseSchema = z.object({
  is_available: z.boolean(),
  balance_infos: z.array(rawBalanceInfoSchema).max(MAX_BALANCE_INFOS),
});

import type { ProviderAuthObservation } from "./provider-auth-health";

export interface DeepSeekUsageSourceOptions {
  homeDir?: string;
  baseEnv?: NodeJS.ProcessEnv;
  endpointUrl?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  cacheTtlMs?: number;
  now?: () => number;
  onHealthObserved?: (obs: ProviderAuthObservation, batchId: string) => void;
}

type FileCredentialResult =
  | { kind: "ok"; apiKey: string; label?: string }
  | { kind: "missing" }
  | { kind: "error"; message: string };

interface ParsedDecimal {
  numeric: number;
  negative: boolean;
  absText: string;
}

function getErrnoCode(error: unknown): string | undefined {
  if (error && typeof error === "object" && "code" in error && typeof error.code === "string") {
    return error.code;
  }
  return undefined;
}

function modelProviderPrefix(model: string | undefined): string | undefined {
  if (!model) return undefined;
  const slash = model.indexOf("/");
  if (slash <= 0) return undefined;
  const prefix = model.slice(0, slash).trim().toLowerCase();
  return prefix || undefined;
}

function isSupportedMultiProviderHarness(providerId: string): boolean {
  const family = inferBaseFamilyFromId(providerId);
  if (family === "omp" || family === "pi") return true;
  const lower = providerId.trim().toLowerCase();
  return lower === "opencode" || lower.startsWith("opencode-");
}

function parseStrictDecimal(raw: string | number): ParsedDecimal | null {
  let text: string;
  if (typeof raw === "number") {
    if (!Number.isFinite(raw)) return null;
    text = raw.toString();
    if (!DECIMAL_PATTERN.test(text)) {
      text = raw.toFixed(6).replace(/\.?0+$/u, "");
      if (!DECIMAL_PATTERN.test(text)) return null;
    }
  } else {
    text = raw.trim();
    if (!DECIMAL_PATTERN.test(text)) return null;
  }

  const numeric = Number(text);
  if (!Number.isFinite(numeric)) return null;

  const isNegSign = text.startsWith("-");
  const unsigned = isNegSign ? text.slice(1) : text;
  const dotIdx = unsigned.indexOf(".");
  const rawInt = dotIdx === -1 ? unsigned : unsigned.slice(0, dotIdx);
  const rawFrac = dotIdx === -1 ? "" : unsigned.slice(dotIdx + 1);
  const intPart = rawInt.replace(/^0+(?=\d)/u, "") || "0";
  const fracPart = rawFrac.length >= 2 ? rawFrac : rawFrac.padEnd(2, "0");
  const absText = `${intPart}.${fracPart}`;
  const negative = isNegSign && numeric !== 0;

  return {
    numeric: numeric === 0 ? 0 : numeric,
    negative,
    absText,
  };
}

function formatCurrencyDisplay(currency: string, amount: ParsedDecimal): string {
  const sign = amount.negative ? "-" : "";
  if (currency === "CNY") return `${sign}¥${amount.absText}`;
  if (currency === "USD") return `${sign}$${amount.absText}`;
  return `${sign}${currency} ${amount.absText}`;
}

function resolveBalanceTone(
  currency: string,
  remaining: number,
  isAvailable: boolean,
): UsageWindow["tone"] {
  if (!isAvailable || remaining <= 0) return "danger";
  if (currency === "CNY") return remaining < 10 ? "warning" : "ok";
  if (currency === "USD") return remaining < 2 ? "warning" : "ok";
  return remaining < 5 ? "warning" : "ok";
}

function parseRetryAfterMs(headerValue: string | null, nowMs: number): number {
  const trimmed = headerValue?.trim() ?? "";
  if (!trimmed) return DEFAULT_RETRY_AFTER_MS;

  let delayMs: number | null = null;
  if (/^\d+$/u.test(trimmed)) {
    delayMs = Number(trimmed) * 1_000;
  } else {
    const parsedDate = Date.parse(trimmed);
    if (Number.isFinite(parsedDate)) {
      delayMs = parsedDate - nowMs;
    }
  }
  if (delayMs === null || !Number.isFinite(delayMs)) {
    return DEFAULT_RETRY_AFTER_MS;
  }
  return Math.max(MIN_RETRY_AFTER_MS, Math.min(MAX_RETRY_AFTER_MS, Math.round(delayMs)));
}

function isTimeoutOrAbortError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return error.name === "TimeoutError" || error.name === "AbortError";
}

function isRedirectFetchError(error: unknown): boolean {
  const texts: string[] = [];
  if (error instanceof Error) {
    texts.push(error.message);
    if (error.cause instanceof Error) texts.push(error.cause.message);
    else if (typeof error.cause === "string") texts.push(error.cause);
  }
  return texts.some((text) => /redirect/i.test(text));
}

async function cancelResponseBody(res: Response): Promise<void> {
  try {
    await res.body?.cancel();
  } catch {
    // Ignore cancellation errors on already-closed streams.
  }
}

async function readBoundedText(res: Response, maxBytes: number): Promise<string | null> {
  if (!res.body) {
    const text = await res.text();
    return Buffer.byteLength(text, "utf8") <= maxBytes ? text : null;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, totalBytes).toString("utf8");
}

async function readPrivateCredentialsFile(homeDir: string): Promise<FileCredentialResult> {
  const resolvedHome = resolve(homeDir);
  const uid = typeof process.getuid === "function" ? process.getuid() : null;
  const segments = [ISOLATED_ACCOUNTS_ROOT_DIR, DEEPSEEK_DIR_NAME] as const;

  let currentDir = resolvedHome;
  let dirUnsafeMode = false;
  for (let i = 0; i < segments.length; i += 1) {
    currentDir = join(currentDir, segments[i]!);
    const isFinalDir = i === segments.length - 1;
    let st;
    try {
      st = await lstat(currentDir);
    } catch (error) {
      if (getErrnoCode(error) === "ENOENT") return { kind: "missing" };
      return {
        kind: "error",
        message: `Cannot inspect DeepSeek credentials directory (${DISPLAY_CREDENTIAL_DIR}).`,
      };
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      return {
        kind: "error",
        message: `DeepSeek credentials directory must be a real directory, not a symlink (${DISPLAY_CREDENTIAL_DIR}).`,
      };
    }
    if (uid !== null && st.uid !== uid) {
      return {
        kind: "error",
        message: `DeepSeek credentials directory must be owned by the current user (${DISPLAY_CREDENTIAL_DIR}).`,
      };
    }
    if (process.platform !== "win32" && isFinalDir && (st.mode & 0o077) !== 0) {
      dirUnsafeMode = true;
    }
  }

  const realHome = await realpath(resolvedHome).catch(() => resolvedHome);
  const realDir = await realpath(currentDir).catch(() => currentDir);
  const rel = relative(realHome, realDir);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
    return {
      kind: "error",
      message: `DeepSeek credentials directory must stay inside the user home (${DISPLAY_CREDENTIAL_DIR}).`,
    };
  }

  const credPath = join(currentDir, DEEPSEEK_CREDENTIAL_FILE);
  const openFlags =
    constants.O_RDONLY |
    (typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0) |
    (typeof constants.O_NONBLOCK === "number" ? constants.O_NONBLOCK : 0);

  let fh: Awaited<ReturnType<typeof open>> | null = null;
  try {
    fh = await open(credPath, openFlags);
  } catch (error) {
    const code = getErrnoCode(error);
    if (code === "ENOENT") return { kind: "missing" };
    if (dirUnsafeMode) {
      return {
        kind: "error",
        message: `DeepSeek credentials directory has unsafe permissions (expected 0700 on ${DISPLAY_CREDENTIAL_DIR}).`,
      };
    }
    if (code === "ELOOP") {
      return {
        kind: "error",
        message: `DeepSeek credentials file must not be a symlink (${DISPLAY_CREDENTIAL_PATH}).`,
      };
    }
    return {
      kind: "error",
      message: `Cannot read DeepSeek credentials file (${DISPLAY_CREDENTIAL_PATH}).`,
    };
  }

  try {
    if (dirUnsafeMode) {
      return {
        kind: "error",
        message: `DeepSeek credentials directory has unsafe permissions (expected 0700 on ${DISPLAY_CREDENTIAL_DIR}).`,
      };
    }
    const st = await fh.stat();
    if (!st.isFile()) {
      return {
        kind: "error",
        message: `DeepSeek credentials file must be a regular file (${DISPLAY_CREDENTIAL_PATH}).`,
      };
    }
    if (uid !== null && st.uid !== uid) {
      return {
        kind: "error",
        message: `DeepSeek credentials file must be owned by the current user (${DISPLAY_CREDENTIAL_PATH}).`,
      };
    }
    if (process.platform !== "win32" && (st.mode & 0o077) !== 0) {
      return {
        kind: "error",
        message: `DeepSeek credentials file has unsafe permissions (expected 0600 on ${DISPLAY_CREDENTIAL_PATH}).`,
      };
    }
    if (st.size > MAX_CREDENTIAL_BYTES) {
      return {
        kind: "error",
        message: `DeepSeek credentials file exceeds the maximum allowed size (${DISPLAY_CREDENTIAL_PATH}).`,
      };
    }

    const buf = Buffer.allocUnsafe(MAX_CREDENTIAL_BYTES + 1);
    let offset = 0;
    while (offset < buf.length) {
      const { bytesRead } = await fh.read(buf, offset, buf.length - offset, null);
      if (bytesRead === 0) break;
      offset += bytesRead;
      if (offset > MAX_CREDENTIAL_BYTES) {
        return {
          kind: "error",
          message: `DeepSeek credentials file exceeds the maximum allowed size (${DISPLAY_CREDENTIAL_PATH}).`,
        };
      }
    }

    let rawJson: unknown;
    try {
      rawJson = JSON.parse(buf.subarray(0, offset).toString("utf8").replace(/^\uFEFF/u, ""));
    } catch {
      return {
        kind: "error",
        message: `DeepSeek credentials file contains invalid JSON (${DISPLAY_CREDENTIAL_PATH}).`,
      };
    }

    const parsed = credentialsFileSchema.safeParse(rawJson);
    if (!parsed.success) {
      return {
        kind: "error",
        message: `DeepSeek credentials file must contain a non-empty apiKey (${DISPLAY_CREDENTIAL_PATH}).`,
      };
    }
    if (API_KEY_INVALID_CHAR_PATTERN.test(parsed.data.apiKey)) {
      return {
        kind: "error",
        message: `DeepSeek API key in ${DISPLAY_CREDENTIAL_PATH} has an invalid format.`,
      };
    }

    return {
      kind: "ok",
      apiKey: parsed.data.apiKey,
      ...(parsed.data.label ? { label: parsed.data.label } : {}),
    };
  } finally {
    await fh.close().catch(() => {});
  }
}

function mapBalanceResponse(raw: unknown): UsageReport {
  const parsed = rawBalanceResponseSchema.safeParse(raw);
  if (!parsed.success) {
    return { status: "error", error: "DeepSeek usage API returned an unexpected response." };
  }

  const { is_available: isAvailable, balance_infos: rawInfos } = parsed.data;
  if (rawInfos.length === 0) {
    if (!isAvailable) {
      return unavailable({
        kind: "no_quota",
        detail: "Insufficient DeepSeek API balance.",
      });
    }
    return { status: "error", error: "DeepSeek usage API returned no balance entries." };
  }

  const balances: UsageBalance[] = [];
  const details: UsageDetail[] = [];

  const seenCurrencies = new Set<string>();
  let hasHealthyBalance = false;
  let hasPositiveBalance = false;
  for (const info of rawInfos) {
    const currency = info.currency.trim().toUpperCase();
    if (!ISO_CURRENCY_PATTERN.test(currency)) {
      return { status: "error", error: "DeepSeek usage API returned an unexpected response." };
    }
    if (seenCurrencies.has(currency)) continue;
    seenCurrencies.add(currency);

    const total = parseStrictDecimal(info.total_balance);
    if (!total) {
      return { status: "error", error: "DeepSeek usage API returned an unexpected response." };
    }
    let granted: ParsedDecimal | undefined;
    if (info.granted_balance !== undefined) {
      const parsedGranted = parseStrictDecimal(info.granted_balance);
      if (!parsedGranted) {
        return { status: "error", error: "DeepSeek usage API returned an unexpected response." };
      }
      granted = parsedGranted;
    }

    let toppedUp: ParsedDecimal | undefined;
    if (info.topped_up_balance !== undefined) {
      const parsedToppedUp = parseStrictDecimal(info.topped_up_balance);
      if (!parsedToppedUp) {
        return { status: "error", error: "DeepSeek usage API returned an unexpected response." };
      }
      toppedUp = parsedToppedUp;
    }

    const currencyLower = currency.toLowerCase();
    const tone = resolveBalanceTone(currency, total.numeric, isAvailable);
    if (total.numeric > 0) hasPositiveBalance = true;
    if (tone === "ok") hasHealthyBalance = true;

    if (currency === "USD") {
      balances.push({
        id: "balance_usd",
        label: "Balance (USD)",
        shortLabel: "",
        remaining: total.numeric,
        unit: "usd",
        tone,
      });
    } else {
      // Paseo's UsageBalance only accepts "usd" | "credits" | "requests" | "tokens" and
      // resolvePinnedUsage only pins windows/balances; "credits" avoids "$" prefixing while
      // shortLabel keeps the ISO currency code (e.g. "CNY") visible in pinned summaries.
      balances.push({
        id: `balance_${currencyLower}`,
        label: `Balance (${currency})`,
        shortLabel: currency,
        remaining: total.numeric,
        unit: "credits",
        tone,
      });
    }

    const showBreakdown =
      (granted !== undefined && granted.numeric > 0) ||
      (toppedUp !== undefined && Math.abs(toppedUp.numeric - total.numeric) > 1e-9);
    if (showBreakdown) {
      if (toppedUp !== undefined && toppedUp.numeric > 0) {
        details.push({
          id: `topped_up_${currencyLower}`,
          label: `Topped up (${currency})`,
          value: formatCurrencyDisplay(currency, toppedUp),
        });
      }
      if (granted !== undefined && granted.numeric > 0) {
        details.push({
          id: `granted_${currencyLower}`,
          label: `Granted (${currency})`,
          value: formatCurrencyDisplay(currency, granted),
        });
      }
    }
  }

  // Surface an explicit Status row whenever funds are insufficient, depleted, or low so
  // Paseo 0.21.5 Usage cards display a clear text alert even though they ignore detail/remaining tones.
  if (!isAvailable) {
    details.unshift({
      id: "api_status",
      label: "Status",
      value: "Insufficient balance",
      tone: "danger",
    });
  } else if (!hasPositiveBalance) {
    details.unshift({
      id: "api_status",
      label: "Status",
      value: "Depleted",
      tone: "danger",
    });
  } else if (!hasHealthyBalance) {
    details.unshift({
      id: "api_status",
      label: "Status",
      value: "Low balance",
      tone: "warning",
    });
  }

  return {
    status: "available",
    windows: [],
    balances,
    details,
  };
}

export function createDeepSeekUsageSource(
  options: DeepSeekUsageSourceOptions = {},
): UsageSourceRegistration {
  const resolveHomeDir = () => options.homeDir ?? homedir();
  const resolveEnv = () => options.baseEnv ?? process.env;
  const endpointUrl = options.endpointUrl ?? DEEPSEEK_BALANCE_ENDPOINT;
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
  const now = options.now ?? Date.now;
  let fetchSeq = 0;
  const emitHealth = (
    status: ProviderAuthObservation["status"],
    problemKind: ProviderAuthObservation["problemKind"],
    lowBalance: boolean,
    fresh: boolean,
  ): void => {
    if (!options.onHealthObserved) return;
    fetchSeq += 1;
    try {
      options.onHealthObserved(
        {
          slotKey: DEEPSEEK_USAGE_SOURCE_ID,
          family: "deepseek",
          status,
          problemKind,
          lowBalance,
          fresh,
          observedAtIso: new Date(now()).toISOString(),
        },
        `ds-${fetchSeq}`,
      );
    } catch {
      // Never break usage reporting on health observer failures.
    }
  };

  const resolveGlobalTarget = async (): Promise<{
    store: DeepSeekInput["store"];
    envKey?: string;
    account: UsageAccount;
  } | null> => {
    const envKey = resolveEnv()[DEEPSEEK_ENV_VAR]?.trim();
    if (envKey) {
      return {
        store: "env",
        envKey,
        account: {
          key: "default",
          input: { store: "env" },
        },
      };
    }

    const fileResult = await readPrivateCredentialsFile(resolveHomeDir());
    if (fileResult.kind === "missing") return null;
    return {
      store: "file",
      account: {
        key: "default",
        ...(fileResult.kind === "ok" && fileResult.label ? { label: fileResult.label } : {}),
        input: { store: "file" },
      },
    };
  };

  return {
    id: DEEPSEEK_USAGE_SOURCE_ID,
    label: "DeepSeek",
    icon: "assets/deepseek-icon.svg",
    input: deepSeekInputSchema,
    refresh: "automatic",
    cacheTtlMs,

    async discover(scope: UsageScope): Promise<UsageAccount[]> {
      if (scope.kind === "session") {
        if (
          !isSupportedMultiProviderHarness(scope.provider) ||
          modelProviderPrefix(scope.model) !== "deepseek"
        ) {
          return [];
        }
        const target = await resolveGlobalTarget();
        if (!target) return [];
        const sessionEnvKey = scope.env[DEEPSEEK_ENV_VAR]?.trim();
        if (target.store === "env") {
          return sessionEnvKey && sessionEnvKey === target.envKey ? [target.account] : [];
        }
        // Host uses private file store: if the session overrides DEEPSEEK_API_KEY, avoid
        // attributing the host file account's balance to a different key.
        if (sessionEnvKey) return [];
        return [target.account];
      }

      const target = await resolveGlobalTarget();
      return target ? [target.account] : [];
    },

    async fetch(value: unknown): Promise<UsageReport> {
      const parsedInput = deepSeekInputSchema.parse(value);
      let apiKey: string;

      if (parsedInput.store === "env") {
        const envKey = resolveEnv()[DEEPSEEK_ENV_VAR]?.trim();
        if (!envKey) {
          return {
            status: "error",
            error: `DeepSeek usage requires ${DEEPSEEK_ENV_VAR}.`,
          };
        }
        if (API_KEY_INVALID_CHAR_PATTERN.test(envKey)) {
          return {
            status: "error",
            error: `${DEEPSEEK_ENV_VAR} has an invalid format.`,
          };
        }
        apiKey = envKey;
      } else {
        const fileResult = await readPrivateCredentialsFile(resolveHomeDir());
        if (fileResult.kind === "missing") {
          return {
            status: "error",
            error: `DeepSeek credentials file not found (${DISPLAY_CREDENTIAL_PATH}).`,
          };
        }
        if (fileResult.kind === "error") {
          return { status: "error", error: fileResult.message };
        }
        apiKey = fileResult.apiKey;
      }

      const controller = new AbortController();
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, timeoutMs);
      timer.unref?.();

      try {
        let response: Response;
        try {
          response = await fetchImpl(endpointUrl, {
            method: "GET",
            headers: {
              Authorization: `Bearer ${apiKey}`,
              Accept: "application/json",
            },
            redirect: "error",
            signal: controller.signal,
          });
        } catch (error) {
          if (timedOut || isTimeoutOrAbortError(error)) {
            return { status: "error", error: "DeepSeek usage request timed out." };
          }
          if (isRedirectFetchError(error)) {
            return { status: "error", error: "DeepSeek usage API returned an unexpected redirect." };
          }
          return { status: "error", error: "Failed to reach DeepSeek usage API." };
        }

        if (response.status >= 300 && response.status < 400) {
          await cancelResponseBody(response);
          return { status: "error", error: "DeepSeek usage API returned an unexpected redirect." };
        }
        if (response.status === 401 || response.status === 403) {
          await cancelResponseBody(response);
          emitHealth("auth_failed", "rejected", false, true);
          return unavailable({ kind: "rejected", status: response.status });
        }
        if (response.status === 429) {
          const retryAfterMs = parseRetryAfterMs(response.headers.get("retry-after"), now());
          await cancelResponseBody(response);
          return {
            status: "error",
            error: "DeepSeek usage API rate limited (HTTP 429).",
            retryAt: new Date(now() + retryAfterMs).toISOString(),
          };
        }
        if (!response.ok) {
          const status = response.status;
          await cancelResponseBody(response);
          return { status: "error", error: `DeepSeek usage API returned HTTP ${status}.` };
        }

        let bodyText: string | null;
        try {
          bodyText = await readBoundedText(response, MAX_RESPONSE_BYTES);
        } catch (error) {
          await cancelResponseBody(response);
          if (timedOut || isTimeoutOrAbortError(error)) {
            return { status: "error", error: "DeepSeek usage request timed out." };
          }
          return { status: "error", error: "Failed to reach DeepSeek usage API." };
        }

        if (bodyText === null) {
          return { status: "error", error: "DeepSeek usage API returned an unexpected response." };
        }

        let json: unknown;
        try {
          json = JSON.parse(bodyText);
        } catch {
          return { status: "error", error: "DeepSeek usage API returned an unexpected response." };
        }

        const mapped = mapBalanceResponse(json);
        if (mapped.status === "available") {
          const apiStatus = mapped.details?.find((d) => d.id === "api_status");
          const lowBal = Boolean(apiStatus && (apiStatus.tone === "warning" || apiStatus.tone === "danger"));
          emitHealth(lowBal ? "low_balance" : "ok", null, lowBal, true);
        }
        return mapped;
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
