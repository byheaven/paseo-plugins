import {
  ANTIGRAVITY_BUDGET_MS, ANTIGRAVITY_RUN_MS, AntigravityUsage, type AntigravityDemand, type AntigravityReadMeta,
} from "./antigravity-usage";
import { filterLiveAntigravityWindows } from "../shared/antigravity-pool";
import { isOmpUltra, isUltraReport } from "../shared/omp-quota";
import { supplementOmpUsage } from "./omp-quota";
import type { CooldownStore } from "./cooldown-store";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import { SMART_ROUTER_PROVIDER_ID } from "../shared/settings";
import {
  buildProviderMetaMap,
  inferBaseFamilyFromId,
  isCodexFamily,
  isClaudeFamily,
  isFamilyDisabled,
  type ProviderBaseFamily,
  type ProviderRuntimeMeta,
} from "../shared/provider-family";
import {
  canonicalizeWindowEvidence,
  isFreshCreditsObservationTime,
  type ProviderObservationEvidence,
  type WindowSampleEvidence,
} from "../shared/quota-rebound";
import type { CodexFastDecision } from "../shared/routing-engine";
import type { HostProviderCatalogEntry } from "../shared/rpc";
import {
  getCodexCreditsRemaining,
  getCodexCreditsState,
  hasConflictingUsageReports,
  hasConfirmedZeroCredits,
  hasCodexCreditsExposure,
  isCodexCreditsBalance,
  hasPaidSubscriptionCredits,
  hasSubscriptionQuotaWindows,
  isAntigravityProvider,
  isFreePlanReport,
  isProtectedPaidCreditsReport,
  isSparkQuotaWindow,
  type CodexCreditsState,
  type CodexResetCreditsSummary,
  type NormalizedUsageBalance,
  type NormalizedUsageReport,
  type NormalizedUsageWindow,
} from "../shared/usage-types";
import {
  hashAnonymousAccountId,
  isPersistentAntigravityIdentity,
} from "./account-identity";
import { ANTIGRAVITY_SIDEBAR_USAGE_SOURCE_ID } from "./antigravity-usage-source";
import { CLOUD_GEMINI_USAGE_SOURCE_ID } from "./cloud-gemini-usage";
import { DEEPSEEK_USAGE_SOURCE_ID } from "./deepseek-usage-source";
import { RESERVED_PROVIDER_IDS } from "./isolated-home-guard";
import {
  inspectDefaultHomeApiKey,
  probeCodexExtrasForSlots,
  probeExtendedProfileUsages,
  readClaudeHomeIdentity,
  readCodexHomeIdentity,
  readProbedAccountId,
  resolveDefaultClaudeConfigTarget,
  resolveDefaultCodexHomePath,
  type AntigravityReader,
  type CodexExtrasProbeResult,
  type DefaultHomeApiKeyInspection,
  type LocalAccountIdentity,
} from "./engine-profile-probes";
import { resolvePaseoHome, resolvePluginDataDir } from "./paths";
import {
  readHostProviderMetaResult,
  type HostProviderMetaResult,
} from "./provider-profile-store";

type Paseo = PluginHandlerContext["paseo"];

const FRESH_TTL_MS = 60_000;
const STALE_TTL_MS = 5 * 60_000;
const HOST_PROVIDERS_TTL_MS = 5 * 60_000;
const HOOK_WAIT_BUDGET_MS = 1_500;
export const CREDITS_BURN_FRESH_WAIT_BUDGET_MS = 7_500;
const SDK_USAGE_TIMEOUT_MS = 15_000;

const usageWindowSchema = z.object({
  id: z.string(),
  label: z.string().optional(),
  usedPct: z.number().nullable().optional(),
  remainingPct: z.number().nullable().optional(),
  resetsAt: z.string().nullable().optional(),
  durationSeconds: z.number().nullable().optional(),
});

const usageBalanceSchema = z.object({
  id: z.string(),
  label: z.string().optional(),
  remaining: z.number().nullable().optional(),
  unit: z.string().optional(),
});

const cliUsageEntrySchema = z.object({
  id: z.string().optional(),
  sourceId: z.string(),
  refresh: z.string().optional(),
  refreshDeferred: z
    .union([
      z.boolean(),
      z
        .object({
          reason: z.string(),
          retryAt: z.string(),
        })
        .passthrough(),
    ])
    .nullable()
    .optional(),
  fetchedAt: z.string().nullable().optional(),
  successfulAt: z.string().nullable().optional(),
  account: z
    .object({
      label: z.string().nullable().optional(),
    })
    .nullable()
    .optional(),
  report: z
    .object({
      status: z.string(),
      problem: z.unknown().optional(),
      details: z.array(z.unknown()).nullish(),
      planLabel: z.string().nullable().optional(),
      observedAt: z.string().nullable().optional(),
      windows: z.array(usageWindowSchema).optional(),
      balances: z.array(usageBalanceSchema).nullable().optional(),
    })
    .optional(),
});

const cliUsageOutputSchema = z.array(cliUsageEntrySchema);

const directProbeBalanceRecordSchema = z.object({
  creditsState: z.enum(["positive", "zero", "unknown", "absent"]),
  creditsRemaining: z.number().nullable(),
  observedAtMs: z.number(),
  accountId: z.string().nullable().optional(),
});

type DirectProbeBalanceRecord = z.output<typeof directProbeBalanceRecordSchema>;

const routerStateSchema = z.object({
  lastCodexFastOn: z.boolean().optional(),
  lastCodexFastOnByProvider: z.record(z.string(), z.boolean()).optional(),
  protectedProviders: z.array(z.string()).optional(),
  creditsProviders: z.array(z.string()).optional(),
  revokedCreditsBurnProviders: z.array(z.string()).optional(),
  lastKnownAccountKeyByProvider: z.record(z.string(), z.string()).optional(),
  directProbeBalances: z.record(z.string(), directProbeBalanceRecordSchema).optional(),
  updatedAt: z.string().optional(),
});

// Process-wide per-statePath serialization and latest-instance ownership so a disposed old
// instance during plugin reload can never clobber a newer live instance's persisted state (#11).
const STATE_PATH_WRITE_CHAINS = new Map<string, Promise<void>>();
const STATE_PATH_LATEST_OWNER = new Map<string, symbol>();

interface AttributedUsageReport extends NormalizedUsageReport {
  /** Internal Paseo usage entry ID (e.g. "codex:<accountId>"). Stripped before public output. */
  _entryId?: string | null;
  _manual?: boolean;
  _extraUsageDisabled?: boolean;
  /** True when Paseo returned a cached report because a live refresh was deferred or failed. */
  _refreshDeferred?: boolean;
  /** Internal explicit account ID. Stripped before public output. */
  _accountId?: string | null;
  /** True when returned by a direct isolated slot probe in the current refresh cycle. */
  _fromDirectProbe?: boolean;
  /** True when returned by anonymous legacy SDK fallback (excluded from thaw/rebound evidence). */
  _fromSdkFallback?: boolean;
}

function stripInternalUsageFields(report: AttributedUsageReport): NormalizedUsageReport {
  return {
    sourceId: report.sourceId,
    status: report.status,
    planLabel: report.planLabel,
    ...(report.accountLabel !== undefined ? { accountLabel: report.accountLabel } : {}),
    ...(report.ompGoogleUltra !== undefined ? { ompGoogleUltra: report.ompGoogleUltra } : {}),
    ...(report.ompGoogleProblem ? { ompGoogleProblem: report.ompGoogleProblem } : {}),
    ...(report.authStatus !== undefined ? { authStatus: report.authStatus } : {}),
    ...(report.billingHint !== undefined ? { billingHint: report.billingHint } : {}),
    ...(report.hasUnknownCredits !== undefined
      ? { hasUnknownCredits: report.hasUnknownCredits }
      : {}),
    ...(report.observedAt !== undefined ? { observedAt: report.observedAt } : {}),
    ...(report.resetCredits !== undefined ? { resetCredits: report.resetCredits } : {}),
    windows: report.windows.filter((w) => !isSparkQuotaWindow(w)),
    balances: report.balances,
  };
}

function normalizeWindows(
  raw: readonly z.output<typeof usageWindowSchema>[] | undefined,
): NormalizedUsageWindow[] {
  return (raw ?? [])
    .map((w) => ({
      id: w.id,
      label: w.label?.trim() || w.id,
      usedPct: typeof w.usedPct === "number" && Number.isFinite(w.usedPct) ? w.usedPct : null,
      remainingPct:
        typeof w.remainingPct === "number" && Number.isFinite(w.remainingPct) ? w.remainingPct : null,
      resetsAt: typeof w.resetsAt === "string" && w.resetsAt.trim() ? w.resetsAt.trim() : null,
      durationSeconds:
        typeof w.durationSeconds === "number" && Number.isFinite(w.durationSeconds)
          ? w.durationSeconds
          : null,
    }))
    .filter((w) => !isSparkQuotaWindow(w));
}

function normalizeBalances(
  raw: readonly z.output<typeof usageBalanceSchema>[] | null | undefined,
): NormalizedUsageBalance[] {
  return (raw ?? []).map((b) => ({
    id: b.id,
    label: b.label?.trim() || b.id,
    remaining: typeof b.remaining === "number" && Number.isFinite(b.remaining) ? b.remaining : null,
    unit: b.unit?.trim() || "",
  }));
}

function normalizeStatus(status: string | undefined): NormalizedUsageReport["status"] {
  if (status === "available") return "available";
  if (status === "unavailable") return "unavailable";
  return "error";
}

const SMART_ROUTER_OWNED_USAGE_SOURCE_IDS = new Set<string>([
  SMART_ROUTER_PROVIDER_ID,
  DEEPSEEK_USAGE_SOURCE_ID,
  ANTIGRAVITY_SIDEBAR_USAGE_SOURCE_ID,
  CLOUD_GEMINI_USAGE_SOURCE_ID,
]);

function filterOutSelf<T extends NormalizedUsageReport>(reports: T[]): T[] {
  return reports.filter((r) => !SMART_ROUTER_OWNED_USAGE_SOURCE_IDS.has(r.sourceId));
}

function extractExplicitAccountId(sourceId: string, entryId: string | null): string | null {
  if (!entryId) return null;
  const prefix = `${sourceId}:`;
  if (entryId.startsWith(prefix)) {
    const rest = entryId.slice(prefix.length).trim();
    return rest || null;
  }
  return null;
}

// Failed Claude discovery can return a hash of the credential locator. It supplies
// neither an account identity nor quota, even alongside identified sibling reports.
function isFailedClaudeLocator(r: AttributedUsageReport): boolean {
  return r.sourceId === "claude" && r.status !== "available" && r.authStatus === "unknown" &&
    /^[a-f0-9]{64}$/i.test(r._accountId ?? "") && !hasCodexCreditsExposure(r) &&
    r.billingHint !== "metered";
}

function parseUsageEntries(rawEntries: unknown): AttributedUsageReport[] | null {
  if (!Array.isArray(rawEntries)) return null;
  const parsedEntries: z.output<typeof cliUsageEntrySchema>[] = [];
  for (const raw of rawEntries) {
    const parsed = cliUsageEntrySchema.safeParse(raw);
    if (parsed.success) parsedEntries.push(parsed.data);
  }
  if (rawEntries.length > 0 && parsedEntries.length === 0) return null;
  return filterOutSelf(
    parsedEntries.map((entry) => {
      const status = normalizeStatus(entry.report?.status);
      const entryId = entry.id?.trim() || null;
      const problem = entry.report?.problem;
      const kind = problem && typeof problem === "object" && "kind" in problem ? problem.kind : null;
      const googleProblem = entry.sourceId === "omp" && entryId?.startsWith("omp:google-ai-ultra.") &&
        status === "unavailable" && (kind === "rejected" || kind === "expired") ? kind : null;
      const accountId =
        entry.sourceId === "codex" || entry.sourceId === "claude"
          ? extractExplicitAccountId(entry.sourceId, entryId)
          : null;
      // Claude reports spendable extra usage in USD, sometimes only as an enabled flag.
      const extraDetails = entry.report?.details?.filter(
        (d): d is { id: string; value?: unknown } =>
          !!d && typeof d === "object" && "id" in d && d.id === "extra_usage",
      );
      const extraUsage = entry.sourceId === "claude" && (
        extraDetails?.some(d => d.value !== "Disabled") ||
        entry.report?.balances?.some(b => b.id === "extra_usage_monthly" && b.remaining !== 0) ||
        entry.report?.windows?.some(w => w.id === "extra_usage_monthly")
      );
      const refreshDeferred = Boolean(entry.refreshDeferred);
      // Preserve upstream sampling time. When Paseo defers a refresh on transient failure, it can
      // bump `fetchedAt` while keeping an older `successfulAt` / cached `report`: never promote
      // `fetchedAt` into a fresh `observedAt` for available quota when `refreshDeferred` is true.
      const observedAt =
        (typeof entry.report?.observedAt === "string" && entry.report.observedAt.trim()) ||
        (typeof entry.successfulAt === "string" && entry.successfulAt.trim()) ||
        ((!refreshDeferred || status !== "available") && typeof entry.fetchedAt === "string" && entry.fetchedAt.trim()) ||
        null;
      return {
        sourceId: entry.sourceId,
        status,
        planLabel: entry.report?.planLabel?.trim() || null,
        accountLabel: entry.account?.label?.trim() || null,
        authStatus: status === "available" ? "authenticated" as const
          : entry.sourceId === "claude" && kind === "rejected" ? "unauthenticated" as const : "unknown" as const,
        ...(extraUsage ? { hasUnknownCredits: true } : {}),
        ...(extraDetails?.some(d => d.value === "Disabled") ? { _extraUsageDisabled: true } : {}),
        ...(entry.sourceId === "omp" && entryId?.startsWith("omp:")
          ? { ompGoogleUltra: entryId.startsWith("omp:google-ai-ultra.") } : {}),
        ...(googleProblem
          ? { ompGoogleProblem: googleProblem, observedAt: entry.fetchedAt ?? observedAt }
          : observedAt ? { observedAt } : {}),
        windows: normalizeWindows(entry.report?.windows),
        balances: normalizeBalances(entry.report?.balances),
        ...(entryId ? { _entryId: entryId } : {}),
        ...(entry.refresh === "manual" ? { _manual: true } : {}),
        ...(refreshDeferred ? { _refreshDeferred: true } : {}),
        ...(accountId ? { _accountId: accountId } : {}),
      };
    }),
  );
}

function parseCliUsageJson(stdout: string): AttributedUsageReport[] | null {
  try {
    return parseUsageEntries(JSON.parse(stdout));
  } catch {
    return null;
  }
}

export const parseCliUsageJsonForTest = parseCliUsageJson;
export const parseUsageEntriesForTest = parseUsageEntries;

function buildProbeEnv(): Record<string, string> {
  const home = homedir();
  const extraPath = [`${home}/.local/bin`, "/opt/homebrew/bin", "/usr/local/bin"].join(":");
  const basePath = process.env.PATH ?? "/usr/bin:/bin";
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (typeof v === "string") env[k] = v;
  }
  env.PATH = `${extraPath}:${basePath}`;
  return env;
}

export async function readLocalDisabledProviders(): Promise<Set<string>> {
  const disabled = new Set<string>();
  try {
    const raw = await readFile(join(resolvePaseoHome(), "config.json"), "utf8");
    const parsed = JSON.parse(raw) as {
      agents?: { providers?: Record<string, { enabled?: unknown }> };
      plugins?: Record<string, { enabled?: unknown }>;
    };
    if (parsed.plugins?.["better-paseo-antigravity"]?.enabled === false) {
      disabled.add("better-paseo-antigravity");
    }
    const providers = parsed.agents?.providers;
    if (providers && typeof providers === "object") {
      for (const [name, entry] of Object.entries(providers)) {
        if (entry && typeof entry === "object" && entry.enabled === false) {
          disabled.add(name);
        }
      }
    }
  } catch {
  }
  return disabled;
}

export interface UsageProbeLike {
  usage?: {
    list?(options?: {
      forceRefresh?: boolean;
      reportIds?: string[];
      timeoutMs?: number;
    }): Promise<{ reports?: readonly unknown[] } | readonly unknown[]>;
  };
}

function extractUsageListReports(payload: unknown): readonly unknown[] | null {
  if (Array.isArray(payload)) return payload;
  if (payload && typeof payload === "object" && Array.isArray((payload as { reports?: unknown }).reports)) {
    return (payload as { reports: readonly unknown[] }).reports;
  }
  return null;
}

export async function probeLiveUsageDirect(
  paseo: UsageProbeLike | null,
  options?: { forceRefresh?: boolean },
): Promise<NormalizedUsageReport[]> {
  const listUsage = paseo?.usage?.list;
  if (typeof listUsage !== "function") {
    return supplementOmpUsage([], buildProbeEnv());
  }

  const deadline = Date.now() + SDK_USAGE_TIMEOUT_MS;
  const callList = async (params: {
    forceRefresh?: boolean;
    reportIds?: string[];
    timeoutMs: number;
  }): Promise<AttributedUsageReport[]> => {
    const remaining = Math.max(1, params.timeoutMs);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const payload = await Promise.race([
        listUsage.call(paseo!.usage, {
          ...(params.forceRefresh ? { forceRefresh: true } : {}),
          ...(params.reportIds ? { reportIds: params.reportIds } : {}),
          timeoutMs: remaining,
        }),
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), remaining);
          timer.unref?.();
        }),
      ]);
      const rawReports = extractUsageListReports(payload);
      return rawReports ? (parseUsageEntries(rawReports) ?? []) : [];
    } catch {
      return [];
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };

  // Safe from re-entrancy because smart-router's own UsageSources read only cached snapshots and
  // never await refreshUsage(); self-owned sourceIds are also filtered out of targeted refreshes.
  const parsed = await callList({ timeoutMs: SDK_USAGE_TIMEOUT_MS });
  if (options?.forceRefresh && parsed.length > 0) {
    // Global forceRefresh would invoke manual quota sources (e.g. Antigravity `agy -p /usage`).
    // Target automatic non-Antigravity reports by opaque reportId in a single batched RPC.
    const targets = parsed.filter(
      (r) =>
        !r._manual &&
        !isAntigravityProvider(r.sourceId) &&
        !SMART_ROUTER_OWNED_USAGE_SOURCE_IDS.has(r.sourceId) &&
        typeof r._entryId === "string" &&
        r._entryId.startsWith(`${r.sourceId}:`) &&
        /^[a-z][a-z0-9.-]*:[\w.:-]{1,256}$/.test(r._entryId),
    );
    const remaining = deadline - Date.now();
    if (targets.length > 0 && remaining > 0) {
      const refreshed = await callList({
        forceRefresh: true,
        reportIds: targets.map((t) => t._entryId!),
        timeoutMs: remaining,
      });
      const refreshedById = new Map<string, AttributedUsageReport>();
      for (const row of refreshed) {
        if (row._entryId) refreshedById.set(row._entryId, row);
      }
      for (const target of targets) {
        const fresh = refreshedById.get(target._entryId!);
        // Missing or refreshDeferred entries keep the original observation time so an old cached
        // balance can never look freshly verified after a transient refresh failure.
        if (fresh && fresh.sourceId === target.sourceId && !fresh._refreshDeferred) {
          const idx = parsed.indexOf(target);
          if (idx >= 0) parsed[idx] = fresh;
        }
      }
    }
  }

  return supplementOmpUsage(parsed, buildProbeEnv());
}

export interface HostProvidersState {
  availableProviders: Set<string>;
  disabledProviders: Set<string>;
  catalog: HostProviderCatalogEntry[];
  snapshotLoaded: boolean;
  /** Distinguish full `providers.snapshot()` (which supplies model lists) from `listAvailable` fallback. */
  catalogSource?: "snapshot" | "list_available" | "none";
}

export interface UsageSnapshot {
  reports: NormalizedUsageReport[];
  fetchedAtMs: number;
  revision: number;
  slotAccountIds: ReadonlyMap<string, string>;
  isFresh: boolean;
  isExpired: boolean;
}

export function hasValidQuotaWindows(report: NormalizedUsageReport): boolean {
  if (report.status !== "available") return false;
  return report.windows.some(
    (w) =>
      (typeof w.usedPct === "number" && Number.isFinite(w.usedPct)) ||
      (typeof w.remainingPct === "number" && Number.isFinite(w.remainingPct)),
  );
}

function mergeAuthStatus(
  list: readonly NormalizedUsageReport[],
): NormalizedUsageReport["authStatus"] | undefined {
  if (list.some((r) => r.authStatus === "unauthenticated")) return "unauthenticated";
  if (list.some((r) => r.authStatus === "authenticated")) return "authenticated";
  if (list.some((r) => r.authStatus === "unknown")) return "unknown";
  return undefined;
}

function canonicalWindowMergeKey(w: NormalizedUsageWindow): string {
  const low = w.id.trim().toLowerCase();
  if (low === "five_hour" || low === "5h") return "five_hour";
  if (low === "seven_day" || low === "weekly") return "weekly";
  return low;
}

function mergeOrderIndependentWindows(
  list: readonly NormalizedUsageReport[],
): NormalizedUsageWindow[] {
  const byId = new Map<string, NormalizedUsageWindow>();
  const ordered = list
    .slice()
    .sort((a, b) => {
      const aValid = hasValidQuotaWindows(a) ? 1 : 0;
      const bValid = hasValidQuotaWindows(b) ? 1 : 0;
      if (aValid !== bValid) return bValid - aValid;
      return b.windows.length - a.windows.length;
    });
  for (const report of ordered) {
    for (const w of report.windows) {
      if (isSparkQuotaWindow(w)) continue;
      const key = canonicalWindowMergeKey(w);
      const existing = byId.get(key);
      if (!existing) {
        byId.set(key, w);
        continue;
      }
      // Prefer the entry with concrete finite readings, and if both have readings prefer the
      // more conservative (higher usedPct / lower remainingPct) so report order never weakens guards.
      const existingUsed =
        typeof existing.usedPct === "number" && Number.isFinite(existing.usedPct)
          ? existing.usedPct
          : typeof existing.remainingPct === "number" && Number.isFinite(existing.remainingPct)
            ? 100 - existing.remainingPct
            : null;
      const nextUsed =
        typeof w.usedPct === "number" && Number.isFinite(w.usedPct)
          ? w.usedPct
          : typeof w.remainingPct === "number" && Number.isFinite(w.remainingPct)
            ? 100 - w.remainingPct
            : null;
      if (existingUsed === null && nextUsed !== null) {
        byId.set(key, w);
      } else if (existingUsed !== null && nextUsed !== null && nextUsed > existingUsed) {
        byId.set(key, w);
      } else if (
        existingUsed !== null &&
        nextUsed !== null &&
        nextUsed === existingUsed &&
        !existing.resetsAt &&
        w.resetsAt
      ) {
        byId.set(key, w);
      }
    }
  }
  return Array.from(byId.values());
}

function mergeOrderIndependentBalances(
  list: readonly AttributedUsageReport[],
  preferDirectProbe = false,
): NormalizedUsageBalance[] {
  // On forced refresh, an available direct slot probe is authoritative over cached CLI balances
  // so balance drops (positive -> 0 or balance disappearance) take effect immediately.
  if (preferDirectProbe) {
    const directAvailable = list.filter((r) => r._fromDirectProbe && r.status === "available");
    if (directAvailable.length > 0) {
      return mergeOrderIndependentBalances(directAvailable, false);
    }
  }

  const byId = new Map<string, NormalizedUsageBalance>();
  for (const report of list) {
    for (const b of report.balances) {
      const key = b.id.trim().toLowerCase();
      const existing = byId.get(key);
      if (!existing) {
        byId.set(key, b);
        continue;
      }
      // Unknown (null) balance wins fail-closed; otherwise take the lower finite balance
      // conservatively so report order never preserves a stale positive balance.
      if (existing.remaining === null) continue;
      if (b.remaining === null) {
        byId.set(key, b);
        continue;
      }
      if (
        typeof b.remaining === "number" &&
        Number.isFinite(b.remaining) &&
        typeof existing.remaining === "number" &&
        Number.isFinite(existing.remaining) &&
        b.remaining < existing.remaining
      ) {
        byId.set(key, b);
      }
    }
  }
  return Array.from(byId.values());
}

async function attributeCliUsageReports(
  reports: readonly AttributedUsageReport[],
  metaList: readonly ProviderRuntimeMeta[],
  homeOverride?: string,
  inspectDefaultHomes = true,
): Promise<{
  reports: AttributedUsageReport[];
  slotAccountIds: Map<string, string>;
  diskConfirmedSlots: Set<string>;
  mismatchedSlotIds: Set<string>;
  claudeExtraUsage: Map<string, "enabled" | "disabled">;
  detectedApiKeySlots: Map<string, boolean>;
}> {
  const slotAccountIds = new Map<string, string>();
  const diskConfirmedSlots = new Set<string>();
  const mismatchedSlotIds = new Set<string>();
  const claudeExtraUsage = new Map<string, "enabled" | "disabled">();
  const detectedApiKeySlots = new Map<string, boolean>();
  const metaMap = buildProviderMetaMap(metaList);
  const familiesToAttribute = ["codex", "claude"] as const;

  const familySet = new Set<string>(familiesToAttribute);
  const output: AttributedUsageReport[] = reports.filter((r) => !familySet.has(r.sourceId));

  for (const family of familiesToAttribute) {
    const familyReports = reports.filter((r) => r.sourceId === family);
    const customSlots = metaList.filter(
      (m) =>
        m.baseFamily === family &&
        m.id !== family &&
        !m.hasApiKeyEnv &&
        m.billingMode !== "metered" &&
        Boolean(m.isolatedHomePath),
    );

    const defaultMeta = metaMap.get(family);
    const defaultMetaAlreadyMetered = Boolean(
      defaultMeta?.hasApiKeyEnv || defaultMeta?.billingMode === "metered",
    );
    const allowDefaultSymlink = !defaultMeta?.isolatedHomePath;
    const defaultIdentityPromise: Promise<LocalAccountIdentity | null> =
      defaultMetaAlreadyMetered
        ? Promise.resolve({
            accountId: null,
            email: null,
            isApiKey: true,
            hasApiKeyCredentials: defaultMeta?.authStatus !== "unauthenticated",
          })
        : !inspectDefaultHomes && !defaultMeta?.isolatedHomePath
          ? Promise.resolve(null)
          : family === "codex"
            ? readCodexHomeIdentity(
                resolveDefaultCodexHomePath({
                  configuredPath: defaultMeta?.isolatedHomePath,
                  homeOverride,
                }),
                { allowSymlink: allowDefaultSymlink, homeOverride },
              )
            : (() => {
                const target = resolveDefaultClaudeConfigTarget({
                  configuredPath: defaultMeta?.isolatedHomePath,
                  homeOverride,
                });
                return readClaudeHomeIdentity(target.dir, {
                  isDefaultHome: target.isDefaultHome,
                  homeOverride,
                  allowSymlink: allowDefaultSymlink,
                });
              })();

    const [defaultIdentity, customIdentities] = await Promise.all([
      defaultIdentityPromise.catch(() => null),
      Promise.all(
        customSlots.map(async (slot) => {
          const identity =
            family === "codex"
              ? await readCodexHomeIdentity(slot.isolatedHomePath!, { homeOverride }).catch(() => null)
              : await readClaudeHomeIdentity(slot.isolatedHomePath!, {
                  isDefaultHome: false,
                  homeOverride,
                }).catch(() => null);
          return { slot, identity };
        }),
      ),
    ]);

    if (defaultIdentity?.isApiKey) {
      mismatchedSlotIds.add(family);
      if (!defaultMetaAlreadyMetered) {
        detectedApiKeySlots.set(family, defaultIdentity.hasApiKeyCredentials !== false);
      }
    } else if (defaultIdentity && defaultIdentity.accountId) {
      slotAccountIds.set(family, defaultIdentity.accountId);
      diskConfirmedSlots.add(family);
      if (defaultIdentity.claudeExtraUsage) claudeExtraUsage.set(family, defaultIdentity.claudeExtraUsage);
    }
    for (const { slot, identity } of customIdentities) {
      if (identity?.isApiKey) {
        mismatchedSlotIds.add(slot.id);
        detectedApiKeySlots.set(slot.id, identity.hasApiKeyCredentials !== false);
      } else if (identity && identity.accountId) {
        slotAccountIds.set(slot.id, identity.accountId);
        diskConfirmedSlots.add(slot.id);
        if (identity.claudeExtraUsage) claudeExtraUsage.set(slot.id, identity.claudeExtraUsage);
      }
    }

    if (familyReports.length === 0) continue;

    // Single-slot default setup with a single CLI report: preserve report directly for simplicity
    // and backwards compatibility (unless the default slot uses an API key, explicit accountId
    // contradicts the readable default slot, or default slot is explicitly unauthenticated).
    if (customSlots.length === 0 && familyReports.length === 1) {
      const only = familyReports[0]!;
      if (defaultIdentity?.isApiKey) {
        mismatchedSlotIds.add(family);
        continue;
      }
      const explicitReportId = only._accountId?.trim().toLowerCase() || null;
      const explicitDefaultId =
        defaultIdentity && !defaultIdentity.isApiKey
          ? defaultIdentity.accountId?.trim().toLowerCase() || null
          : null;
      if (explicitReportId && explicitDefaultId && explicitReportId !== explicitDefaultId) {
        mismatchedSlotIds.add(family);
        continue;
      }
      if (defaultMeta?.authStatus === "unauthenticated" && !explicitReportId && !only.accountLabel) {
        mismatchedSlotIds.add(family);
        continue;
      }
      if (explicitReportId && !slotAccountIds.has(family)) {
        slotAccountIds.set(family, explicitReportId);
      }
      output.push(only);
      continue;
    }

    // Single-slot default setup with multiple conflicting CLI reports and no readable local
    // identity to disambiguate them: preserve all conflicting entries so downstream consumers
    // see `hasConflictingUsageReports === true` and fail closed instead of silently dropping them.
    if (
      customSlots.length === 0 &&
      familyReports.length > 1 &&
      !defaultIdentity?.accountId &&
      !defaultIdentity?.email &&
      !defaultIdentity?.isApiKey
    ) {
      output.push(...familyReports);
      continue;
    }

    const candidateSlots: Array<{ id: string; identity: LocalAccountIdentity | null }> = [];
    if (!defaultIdentity?.isApiKey) {
      candidateSlots.push({ id: family, identity: defaultIdentity });
    }
    for (const { slot, identity } of customIdentities) {
      if (!identity?.isApiKey) {
        candidateSlots.push({ id: slot.id, identity });
      }
    }

    for (const report of familyReports) {
      const reportAcctId = report._accountId?.trim().toLowerCase() || null;
      const reportEmail = report.accountLabel?.trim().toLowerCase() || null;

      if (reportAcctId) {
        const idMatches = candidateSlots.filter(
          (s) => s.identity?.accountId?.trim().toLowerCase() === reportAcctId,
        );
        if (idMatches.length > 0) {
          for (const match of idMatches) {
            output.push({ ...report, sourceId: match.id });
          }
          continue;
        }
        // Only fall back to email for a SINGLE unique slot lacking an explicit local accountId;
        // never cross an explicit accountId mismatch or broadcast across shared-email orgs (#10).
        if (reportEmail) {
          const emailOnlyMatches = candidateSlots.filter(
            (s) =>
              !s.identity?.accountId &&
              s.identity?.email?.trim().toLowerCase() === reportEmail,
          );
          if (emailOnlyMatches.length === 1) {
            output.push({ ...report, sourceId: emailOnlyMatches[0]!.id });
          }
        }
        // An unmatched entry in a multi-account response cannot identify which
        // slot changed. Compare each slot's own identity with its persisted key.
        continue;
      }

      if (reportEmail) {
        // Email-only fallback accepts strictly ONE unique matching slot; shared-email orgs
        // without explicit accountId must fail closed instead of duplicating one report (#10).
        const emailMatches = candidateSlots.filter(
          (s) => s.identity?.email?.trim().toLowerCase() === reportEmail,
        );
        if (emailMatches.length === 1) {
          output.push({ ...report, sourceId: emailMatches[0]!.id });
        }
        continue;
      }

      // Anonymous report (no accountId, no email): forbidden whenever any custom subscription slot
      // exists—even if its local identity file is temporarily unreadable—or default is logged out (#10).
      if (
        customSlots.length === 0 &&
        familyReports.length === 1 &&
        !defaultIdentity?.isApiKey &&
        defaultMeta?.authStatus !== "unauthenticated"
      ) {
        output.push(report);
      }
    }
  }

  return {
    reports: output,
    slotAccountIds,
    diskConfirmedSlots,
    mismatchedSlotIds,
    claudeExtraUsage,
    detectedApiKeySlots,
  };
}

function dedupeUsageReports(
  reports: AttributedUsageReport[],
  options?: { preferDirectProbe?: boolean },
): NormalizedUsageReport[] {
  const grouped = new Map<string, AttributedUsageReport[]>();
  for (const r of reports) {
    const key = isUltraReport(r) ? "omp/google-ai-ultra" : r.sourceId;
    const list = grouped.get(key) ?? [];
    list.push(r);
    grouped.set(key, list);
  }
  const result: NormalizedUsageReport[] = [];
  for (const [, list] of grouped) {
    if (list.length === 1) {
      result.push(stripInternalUsageFields(list[0]!));
      continue;
    }

    // Detect REAL identity or billing/protection conflicts (never treating empty base metadata vs
    // enriched extended auth probe metadata as a conflict). Distinct explicit account IDs are
    // ALWAYS a conflict even when emails and plan labels match.
    const nonEmptyAccountIds = new Set(
      list
        .map((r) => (r._accountId ?? r._entryId ?? "").trim().toLowerCase())
        .filter((val) => val.length > 0),
    );
    const nonEmptyAccounts = new Set(
      list
        .map((r) => r.accountLabel?.trim().toLowerCase() ?? "")
        .filter((val) => val.length > 0),
    );
    const nonEmptyPlans = new Set(
      list.map((r) => r.planLabel?.trim().toLowerCase() ?? "").filter((val) => val.length > 0),
    );
    // A purely empty partial report (no windows, no balances, not Free, not unknown credits)
    // is complementary to a full report for the same account/plan and should merge cleanly
    // rather than splitting into a false conflict.
    const isPartialEmptyReport = (r: AttributedUsageReport): boolean =>
      r.windows.length === 0 &&
      r.balances.length === 0 &&
      !isFreePlanReport(r) &&
      r.hasUnknownCredits !== true;
    const hasProtected = list.some(
      (r) => !isPartialEmptyReport(r) && isProtectedPaidCreditsReport(r),
    );
    const hasAvailableNonProtected = list.some(
      (r) => r.status === "available" && !isPartialEmptyReport(r) && !isProtectedPaidCreditsReport(r),
    );
    const hasMetered = list.some((r) => r.billingHint === "metered");
    const hasSubscriptionWindows = list.some(
      (r) => r.billingHint !== "metered" && hasValidQuotaWindows(r),
    );

    const hasRealConflict =
      nonEmptyAccountIds.size > 1 ||
      nonEmptyAccounts.size > 1 ||
      nonEmptyPlans.size > 1 ||
      (hasProtected && hasAvailableNonProtected) ||
      (hasMetered && hasSubscriptionWindows);

    if (hasRealConflict) {
      for (const r of list) {
        result.push(stripInternalUsageFields(r));
      }
      continue;
    }

    // Merge complementary reports deterministically regardless of input order.
    const availableWithWindows = list.find(hasValidQuotaWindows);
    const available = availableWithWindows ?? list.find((r) => r.status === "available");
    const errored = list.find((r) => r.status === "error");
    const base =
      available ?? list.find((r) => r.authStatus === "authenticated") ?? errored ?? list[0]!;
    const mergedAuth = mergeAuthStatus(list);
    const mergedAccount =
      list.find((r) => Boolean(r.accountLabel?.trim()))?.accountLabel?.trim() ?? null;
    const mergedPlan =
      list.find((r) => Boolean(r.planLabel?.trim()))?.planLabel?.trim() ?? null;
    const mergedWindows = mergeOrderIndependentWindows(list);
    const hasDirectAvailable = list.some((r) => r._fromDirectProbe && r.status === "available");
    const mergedBalances = mergeOrderIndependentBalances(
      list,
      options?.preferDirectProbe === true || hasDirectAvailable,
    );
    const status: NormalizedUsageReport["status"] = available
      ? "available"
      : errored && mergedAuth !== "unauthenticated"
        ? "error"
        : base.status;
    const hasUnknownCredits =
      options?.preferDirectProbe && list.some((r) => r._fromDirectProbe && r.status === "available")
        ? list.some((r) => r._fromDirectProbe && r.hasUnknownCredits === true)
        : list.some((r) => r.hasUnknownCredits === true);
    // Preserve upstream `observedAt` conservatively so stale CLI reports cannot look fresher on merge,
    // while retaining the direct probe's own fresh observation timestamp when direct probing succeeded.
    let mergedObservedAt: string | null = null;
    const observedCandidates = hasDirectAvailable
      ? list.filter((r) => r._fromDirectProbe && r.status === "available")
      : list.filter((r) => r.status === "available");
    let oldestMs = Number.POSITIVE_INFINITY;
    for (const r of observedCandidates) {
      if (!r.observedAt) continue;
      const parsed = Date.parse(r.observedAt);
      if (Number.isFinite(parsed) && parsed < oldestMs) {
        oldestMs = parsed;
        mergedObservedAt = r.observedAt;
      }
    }

    const mergedResetCredits =
      list.find((r) => r._fromDirectProbe && r.resetCredits !== undefined)?.resetCredits ??
      list.find((r) => r.resetCredits !== undefined)?.resetCredits;

    result.push({
      sourceId: base.sourceId,
      ...(base.ompGoogleUltra !== undefined ? { ompGoogleUltra: base.ompGoogleUltra } : {}),
      status,
      planLabel: mergedPlan,
      ...(mergedAccount !== null ? { accountLabel: mergedAccount } : { accountLabel: null }),
      ...(mergedAuth !== undefined ? { authStatus: mergedAuth } : {}),
      ...(hasMetered
        ? { billingHint: "metered" as const }
        : base.billingHint
          ? { billingHint: base.billingHint }
          : {}),
      ...(hasUnknownCredits ? { hasUnknownCredits: true } : {}),
      ...(mergedObservedAt ? { observedAt: mergedObservedAt } : {}),
      ...(mergedResetCredits !== undefined ? { resetCredits: mergedResetCredits } : {}),
      windows: mergedWindows,
      balances: mergedBalances,
    });
  }
  return result;
}

function fingerprintUsageReports(reports: readonly NormalizedUsageReport[]): string {
  const normalized = reports
    .slice()
    .sort((a, b) => a.sourceId.localeCompare(b.sourceId))
    .map((r) => ({
      s: r.sourceId,
      st: r.status,
      a: r.authStatus ?? null,
      acct: r.accountLabel ?? null,
      p: r.planLabel ?? null,
      b: r.billingHint ?? null,
      w: r.windows
        .slice()
        .sort((x, y) => x.id.localeCompare(y.id))
        .map((w) => [w.id, w.usedPct, w.remainingPct, w.resetsAt, w.fiveHourDisabled ?? false]),
      bal: r.balances
        .slice()
        .sort((x, y) => x.id.localeCompare(y.id))
        .map((bal) => [bal.id, bal.remaining, bal.unit]),
      rc: r.resetCredits
        ? [
            r.resetCredits.availableCount,
            r.resetCredits.earliestExpiresAt,
            r.resetCredits.credits?.length ?? null,
          ]
        : null,
    }));
  return JSON.stringify(normalized);
}

function fingerprintHostProviders(state: HostProvidersState): string {
  return JSON.stringify({
    loaded: state.snapshotLoaded,
    avail: Array.from(state.availableProviders).sort(),
    dis: Array.from(state.disabledProviders).sort(),
    cat: state.catalog
      .slice()
      .sort((a, b) => a.id.localeCompare(b.id))
      .map((c) => ({
        id: c.id,
        label: c.label,
        avail: c.available,
        dis: c.disabled,
        models: c.models.map((m) => m.id),
        modes: c.modes.map((m) => m.id),
      })),
  });
}

export type UsageCacheChangeKind = "usage" | "host_providers" | "codex_fast";
export interface UsageCacheChangeEvent {
  kind: UsageCacheChangeKind;
  initialHydration: boolean;
}

function isRouterAntigravity(id: string): boolean {
  return id !== "better-paseo-antigravity" && isAntigravityProvider(id);
}

function eligibleAntigravity(slot: ProviderRuntimeMeta): boolean {
  return slot.enabled && !slot.familyDisabledOnHost && slot.baseFamily === "better-paseo-antigravity" &&
    !slot.hasApiKeyEnv && slot.billingMode !== "metered" && slot.authStatus !== "unauthenticated";
}

export class SmartRouterUsageCache {
  private reports: NormalizedUsageReport[] = [];
  private readonly antigravity?: AntigravityUsage;
  private fetchedAtMs = 0;
  private usageEpoch = 0;
  private providerMetaEpoch = 0;
  private hostProvidersEpoch = 0;
  private invalidationSeq = 0;
  private inFlightUsage: Promise<NormalizedUsageReport[]> | null = null;
  private inFlightUsageForce = false;
  private inFlightUsageInvalidationSeq = -1;
  private hostProvidersCache: HostProvidersState | null = null;
  /** In-memory index of confirmed long-window quota rebounds (`provider::accountKey::windowId` -> atMs). */
  private readonly confirmedReboundsByKey = new Map<string, number>();
  private hostProvidersFetchedAtMs = 0;
  private inFlightHostProviders: Promise<HostProvidersState> | null = null;
  private inFlightHostProvidersInvalidationSeq = -1;
  private providerMetaCache: ProviderRuntimeMeta[] | null = null;
  private providerMetaReadError = false;
  private providerMetaFetchedAtMs = 0;
  private inFlightProviderMeta: Promise<ProviderRuntimeMeta[]> | null = null;
  private inFlightProviderMetaForce = false;
  private inFlightProviderMetaInvalidationSeq = -1;
  private lastCodexFastOn: boolean | undefined;
  private lastCodexFastOnByProvider: Record<string, boolean> = {};
  private knownProtectedProviders = new Set<string>();
  private knownCreditsProviders = new Set<string>();
  private revokedCreditsBurnProviders = new Set<string>();
  private revocationSeqByProvider = new Map<string, number>();
  private lastKnownAccountKeyByProvider = new Map<string, string>();
  private directProbeBalances = new Map<string, DirectProbeBalanceRecord>();
  private codexExtrasCache = new Map<
    string,
    {
      accountId: string;
      resetCredits: CodexResetCreditsSummary | null;
      additionalWindows: NormalizedUsageWindow[];
    }
  >();
  private inFlightCodexExtras: Promise<void> | null = null;
  private slotAccountIds = new Map<string, string>();
  private diskConfirmedAccountSlots = new Set<string>();
  private diskIdentityMissingSlots = new Set<string>();
  private diskIdentityRevokedSlots = new Set<string>();
  private creditsCheckedProviders = new Set<string>();
  private ompUltraAccountKey: string | null = null;
  private latestEvidenceByKey = new Map<string, ProviderObservationEvidence>();
  private refreshSeqCounter = 0;
  private defaultHomeApiKeys = new Map<"codex" | "claude", DefaultHomeApiKeyInspection>();
  private refreshDetectedApiKeySlots = new Map<string, { hasCredentials: boolean; seq: number }>();
  private apiKeyDetectionSeq = 0;
  private defaultHomeInspectSeq = 0;
  private reportsRevision = 0;
  private stateLoaded = false;
  private stateLoadFailed = false;
  private stateLoadPromise: Promise<void> | null = null;
  private readonly instanceOwner = Symbol("usage-cache-owner");
  private readonly statePath: string;
  private readonly resolvedStatePath: string;
  private readonly persistentPaseo: Paseo | null = null;
  private paseoRef: Paseo | null = null;
  private warmupTimer: ReturnType<typeof setTimeout> | null = null;
  private backgroundRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  private antigravityTimer: ReturnType<typeof setTimeout> | null = null;
  private periodicTimer: ReturnType<typeof setInterval> | null = null;
  private lastReportsFingerprint: string | null = null;
  private lastHostProvidersFingerprint: string | null = null;
  private readonly listeners = new Set<(event: UsageCacheChangeEvent) => void>();
  private readonly observationListeners = new Set<
    (samples: readonly ProviderObservationEvidence[], nowMs: number) => void
  >();
  private readonly refreshCycleListeners = new Set<
    (cycle: {
      source: "base" | "antigravity";
      refreshSeq: number;
      nowMs: number;
      failed: boolean;
      refreshedProviders: ReadonlySet<string> | null;
      samples: readonly ProviderObservationEvidence[];
    }) => void
  >();
  private readonly forgetListeners = new Set<(providerId?: string) => void>();
  private readonly creditsRevokedListeners = new Set<(providerId: string) => void>();
  private disposed = false;

  constructor(
    private readonly deps?: {
      paseo?: Paseo | null;
      cooldownStore?: CooldownStore;
      statePath?: string;
      homeOverride?: string;
      now?: () => number;
      getDisabledFamilies?: () =>
        | ReadonlySet<ProviderBaseFamily>
        | readonly ProviderBaseFamily[];
      getWeeklyCutoffPct?: () => number;
      // Undefined while the unmasked settings are unavailable. No recovery or grant inference.
      canRecoverSubscription?: (provider: string) => boolean | undefined;
      onSubscriptionRecovered?: (provider: string) => void;
      antigravity?: AntigravityReader;
      getAntigravityProviders?: () => readonly string[];
      probeUsage?: (
        paseo: UsageProbeLike | null,
        options?: { forceRefresh?: boolean },
      ) => Promise<NormalizedUsageReport[]>;
      readDisabledProviders?: () => Promise<Set<string>>;
      readProviderMeta?: () => Promise<ProviderRuntimeMeta[]>;
      readProviderMetaResult?: () => Promise<HostProviderMetaResult>;
      probeExtendedProfiles?: (
        metaList: readonly ProviderRuntimeMeta[],
        availableSourceIds: ReadonlySet<string>,
        options?: {
          disabledFamilies?: ReadonlySet<ProviderBaseFamily> | readonly ProviderBaseFamily[];
          homeOverride?: string;
        },
      ) => Promise<NormalizedUsageReport[]>;
      probeCodexExtras?: (
        metaList: readonly ProviderRuntimeMeta[],
        alreadyProbedSourceIds: ReadonlySet<string>,
        options?: {
          disabledFamilies?: ReadonlySet<ProviderBaseFamily> | readonly ProviderBaseFamily[];
          inspectDefaultHome?: boolean;
          homeOverride?: string;
        },
      ) => Promise<CodexExtrasProbeResult[]>;
    },
  ) {
    if (!deps?.probeUsage || deps.antigravity) {
      this.antigravity = new AntigravityUsage(
        () => this.nowMs(),
        (prev, next, meta) => {
          this.reportsRevision += 1;
          if (meta?.freshRead && next && next.status === "available") {
            this.recordAndEmitAntigravityEvidence(next, meta);
          } else {
            const failedId = next?.sourceId ?? prev?.sourceId;
            if (failedId) {
              this.latestEvidenceByKey.delete(failedId);
              this.notifyRefreshCycle({
                source: "antigravity",
                refreshSeq: this.nextRefreshSeq(),
                nowMs: this.nowMs(),
                failed: true,
                refreshedProviders: new Set([failedId]),
                samples: [],
              });
            }
          }
          if (!prev || !next || fingerprintUsageReports([prev]) !== fingerprintUsageReports([next])) {
            this.notifyListeners("usage", false);
          }
        },
        deps?.antigravity,
        deps?.homeOverride,
      );
    }
    this.persistentPaseo = deps?.paseo ?? null;
    this.paseoRef = this.persistentPaseo;
    this.statePath = deps?.statePath ?? join(resolvePluginDataDir(), "router-state.json");
    this.resolvedStatePath = resolve(this.statePath);
    STATE_PATH_LATEST_OWNER.set(this.resolvedStatePath, this.instanceOwner);
  }

  private nowMs(): number {
    return this.deps?.now ? this.deps.now() : Date.now();
  }

  recordConfirmedRebound(
    provider: string,
    accountKey: string,
    windowId: string,
    reboundAtMs: number,
  ): void {
    if (!provider || !accountKey || !windowId || !Number.isFinite(reboundAtMs)) return;
    const key = `${provider}::${accountKey}::${windowId}`;
    const prev = this.confirmedReboundsByKey.get(key) ?? 0;
    if (reboundAtMs > prev) {
      this.confirmedReboundsByKey.set(key, reboundAtMs);
      this.notifyListeners("codex_fast", false);
    }
  }

  hasConfirmedReboundAfter(
    provider: string,
    declaredAtMs: number | null | undefined,
    accountKeyOverride?: string | null,
  ): boolean {
    if (typeof declaredAtMs !== "number" || !Number.isFinite(declaredAtMs)) return false;
    const accountKey =
      accountKeyOverride ??
      this.getStableAccountKey(provider) ??
      this.peekLatestEvidence(provider)?.accountKey ??
      null;
    if (!accountKey) return false;
    const prefix = `${provider}::${accountKey}::`;
    for (const [key, atMs] of this.confirmedReboundsByKey) {
      if (key.startsWith(prefix) && atMs > declaredAtMs) return true;
    }
    return false;
  }

  peekReboundedWindowKeysAfter(declaredAtMs: number | null | undefined): ReadonlySet<string> {
    const out = new Set<string>();
    if (typeof declaredAtMs !== "number" || !Number.isFinite(declaredAtMs)) return out;
    for (const [key, atMs] of this.confirmedReboundsByKey) {
      if (atMs > declaredAtMs) out.add(key);
    }
    return out;
  }

  peekReboundedProvidersAfter(
    declaredAtMs: number | null | undefined,
  ): ReadonlyMap<string, boolean> {
    const out = new Map<string, boolean>();
    if (typeof declaredAtMs !== "number" || !Number.isFinite(declaredAtMs)) return out;
    for (const [key, atMs] of this.confirmedReboundsByKey) {
      if (atMs <= declaredAtMs) continue;
      const sep1 = key.indexOf("::");
      const sep2 = sep1 > 0 ? key.indexOf("::", sep1 + 2) : -1;
      if (sep1 <= 0 || sep2 <= sep1 + 2) continue;
      const provider = key.slice(0, sep1);
      const acct = key.slice(sep1 + 2, sep2);
      const currentAcct =
        this.getStableAccountKey(provider) ?? this.peekLatestEvidence(provider)?.accountKey ?? null;
      if (currentAcct && currentAcct === acct) {
        out.set(provider, true);
      }
    }
    return out;
  }

  rememberPaseo(paseo: Paseo): void {
    // Never overwrite a persistent server.paseo with a caller-scoped handler context.paseo.
    if (this.persistentPaseo) return;
    if (!this.paseoRef && this.periodicTimer && !this.warmupTimer) {
      void this.scheduleAntigravityRefresh(paseo);
    }
    const isNew = this.paseoRef !== paseo;
    this.paseoRef = paseo;
    if (
      !this.disposed &&
      (isNew || this.hostProvidersCache === null) &&
      !this.inFlightHostProviders &&
      (this.hostProvidersFetchedAtMs <= 0 ||
        this.nowMs() - this.hostProvidersFetchedAtMs > HOST_PROVIDERS_TTL_MS)
    ) {
      void this.getHostProviders(paseo).catch(() => {});
    }
  }

  subscribe(listener: (event: UsageCacheChangeEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  subscribeObservations(
    listener: (samples: readonly ProviderObservationEvidence[], nowMs: number) => void,
  ): () => void {
    this.observationListeners.add(listener);
    return () => {
      this.observationListeners.delete(listener);
    };
  }

  subscribeProviderForget(listener: (providerId?: string) => void): () => void {
    this.forgetListeners.add(listener);
    return () => {
      this.forgetListeners.delete(listener);
    };
  }

  subscribeRefreshCycle(
    listener: (cycle: {
      source: "base" | "antigravity";
      refreshSeq: number;
      nowMs: number;
      failed: boolean;
      refreshedProviders: ReadonlySet<string> | null;
      samples: readonly ProviderObservationEvidence[];
    }) => void,
  ): () => void {
    this.refreshCycleListeners.add(listener);
    return () => {
      this.refreshCycleListeners.delete(listener);
    };
  }

  subscribeCreditsAuthRevoked(listener: (providerId: string) => void): () => void {
    this.creditsRevokedListeners.add(listener);
    return () => {
      this.creditsRevokedListeners.delete(listener);
    };
  }

  private notifyObservations(samples: readonly ProviderObservationEvidence[], nowMs: number): void {
    if (this.disposed || samples.length === 0) return;
    for (const listener of this.observationListeners) {
      try {
        listener(samples, nowMs);
      } catch {
      }
    }
  }

  private notifyRefreshCycle(cycle: {
    source: "base" | "antigravity";
    refreshSeq: number;
    nowMs: number;
    failed: boolean;
    refreshedProviders: ReadonlySet<string> | null;
    samples: readonly ProviderObservationEvidence[];
  }): void {
    if (this.disposed) return;
    for (const listener of this.refreshCycleListeners) {
      try {
        listener(cycle);
      } catch {
      }
    }
  }

  private notifyProviderForget(providerId?: string): void {
    if (this.disposed) return;
    for (const listener of this.forgetListeners) {
      try {
        listener(providerId);
      } catch {
      }
    }
  }

  private notifyCreditsAuthRevoked(providerId: string): void {
    if (this.disposed) return;
    for (const listener of this.creditsRevokedListeners) {
      try {
        listener(providerId);
      } catch {
      }
    }
  }

  private buildEffectiveRevokedCreditsProviders(): Set<string> {
    const out = new Set<string>(this.revokedCreditsBurnProviders);
    for (const id of this.diskIdentityRevokedSlots) out.add(id);
    if (this.stateLoadFailed) {
      out.add("codex");
      out.add("claude");
      for (const meta of this.providerMetaCache ?? []) out.add(meta.id);
      for (const id of this.creditsCheckedProviders) out.add(id);
    }
    return out;
  }

  peekRevokedCreditsBurnProviders(): Set<string> {
    return this.buildEffectiveRevokedCreditsProviders();
  }

  peekLastKnownAccountKey(providerId: string): string | null {
    return this.lastKnownAccountKeyByProvider.get(providerId) ?? null;
  }

  async getLastKnownAccountKey(providerId: string): Promise<string | null> {
    if (!this.stateLoaded) {
      await this.loadState();
    }
    return this.lastKnownAccountKeyByProvider.get(providerId) ?? null;
  }

  async getRevokedCreditsBurnProviders(): Promise<Set<string>> {
    if (!this.stateLoaded) {
      await this.loadState();
    }
    return this.buildEffectiveRevokedCreditsProviders();
  }

  private bumpRevocationSeq(providerId: string): void {
    this.revocationSeqByProvider.set(
      providerId,
      (this.revocationSeqByProvider.get(providerId) ?? 0) + 1,
    );
  }

  async revokeCreditsAuthorization(providerId: string): Promise<void> {
    this.bumpRevocationSeq(providerId);
    if (!this.stateLoaded) {
      await this.loadState();
    }
    if (this.disposed) return;
    const added = !this.revokedCreditsBurnProviders.has(providerId);
    this.revokedCreditsBurnProviders.add(providerId);
    if (added) {
      await this.persistState();
    }
    this.notifyCreditsAuthRevoked(providerId);
  }

  async clearCreditsAuthorizationRevocation(
    providerId: string,
    expectedRevocationSeq?: number,
  ): Promise<boolean> {
    const startSeq = expectedRevocationSeq ?? (this.revocationSeqByProvider.get(providerId) ?? 0);
    if (!this.stateLoaded) {
      await this.loadState();
    }
    if (this.disposed || !this.stateLoaded || this.stateLoadFailed) return false;
    if (this.diskIdentityRevokedSlots.has(providerId)) return false;
    if ((this.revocationSeqByProvider.get(providerId) ?? 0) !== startSeq) return false;
    if (this.revokedCreditsBurnProviders.delete(providerId)) {
      await this.persistState();
    }
    return (
      (this.revocationSeqByProvider.get(providerId) ?? 0) === startSeq &&
      !this.revokedCreditsBurnProviders.has(providerId) &&
      !this.diskIdentityRevokedSlots.has(providerId)
    );
  }

  private evidenceKey(provider: string, ompGoogleUltra?: boolean): string {
    return provider === "omp" && ompGoogleUltra ? "omp/google-ai-ultra" : provider;
  }

  private liveEvidence(sample: ProviderObservationEvidence): ProviderObservationEvidence | undefined {
    if (sample.sourceKind !== "antigravity") return sample;
    const windows = filterLiveAntigravityWindows(sample.windows, this.nowMs());
    return windows.length ? { ...sample, windows } : undefined;
  }

  peekLatestEvidence(
    provider: string,
    model?: string | null,
  ): ProviderObservationEvidence | undefined {
    const key = this.evidenceKey(provider, isOmpUltra(provider, model));
    const sample = this.latestEvidenceByKey.get(key);
    return sample && this.liveEvidence(sample);
  }

  peekAllLatestEvidence(): ProviderObservationEvidence[] {
    return Array.from(this.latestEvidenceByKey.values()).flatMap(s => this.liveEvidence(s) ?? []);
  }

  getStableAccountKey(providerId: string, model?: string | null): string | null {
    if (providerId === "omp" && isOmpUltra(providerId, model)) {
      return this.ompUltraAccountKey;
    }
    if (this.antigravity && isAntigravityProvider(providerId)) {
      const id = this.antigravity.identity(providerId);
      return isPersistentAntigravityIdentity(id) ? id : null;
    }
    if (this.stateLoadFailed || this.diskIdentityMissingSlots.has(providerId)) {
      return null;
    }
    const rawId = this.slotAccountIds.get(providerId);
    return rawId ? hashAnonymousAccountId("acct", rawId) : null;
  }

  private nextRefreshSeq(): number {
    // Seed each cycle from the clock so persisted confirmations survive a plugin restart.
    this.refreshSeqCounter = Math.max(this.refreshSeqCounter + 1, this.nowMs());
    return this.refreshSeqCounter;
  }

  private recordAndEmitAntigravityEvidence(
    report: NormalizedUsageReport,
    meta: AntigravityReadMeta,
  ): void {
    const now = this.nowMs();
    const refreshSeq = this.nextRefreshSeq();
    const metaMap = buildProviderMetaMap(this.peekProviderMeta());
    const windows = canonicalizeWindowEvidence({
      provider: report.sourceId,
      windows: report.windows,
      providerMeta: metaMap,
    });
    const accountKey = isPersistentAntigravityIdentity(meta.accountKey) ? meta.accountKey : null;
    // Use probeStartedAtMs as conservative observation timestamp so a probe started before
    // cooldown.setAt can never pass causality checks after finishing late (H2).
    const evidence: ProviderObservationEvidence = {
      provider: report.sourceId,
      accountKey,
      sourceKind: "antigravity",
      probeId: meta.probeId,
      refreshSeq,
      probeStartedAtMs: meta.probeStartedAtMs,
      observedAtMs: meta.probeStartedAtMs,
      isConflicting: false,
      isMetered: false,
      isFreeOrProtected: isFreePlanReport(report) || isProtectedPaidCreditsReport(report),
      hasPaidCredits: false,
      authStatus: report.authStatus ?? "unknown",
      planLabel: report.planLabel,
      windows,
    };
    const key = this.evidenceKey(report.sourceId, false);
    const prev = this.latestEvidenceByKey.get(key);
    if (prev?.accountKey && accountKey && prev.accountKey !== accountKey) {
      this.notifyProviderForget(report.sourceId);
    }
    this.latestEvidenceByKey.set(key, evidence);
    this.notifyObservations([evidence], now);
    this.notifyRefreshCycle({
      source: "antigravity",
      refreshSeq,
      nowMs: now,
      failed: false,
      refreshedProviders: new Set([report.sourceId]),
      samples: [evidence],
    });
  }

  private buildPreMergeEvidence(params: {
    attributedReports: readonly AttributedUsageReport[];
    directReports: readonly AttributedUsageReport[];
    combinedReports: readonly NormalizedUsageReport[];
    slotAccountIds: ReadonlyMap<string, string>;
    metaMap: ReadonlyMap<string, ProviderRuntimeMeta>;
    refreshSeq: number;
    baseProbeId: string;
    baseProbeStartedAtMs: number;
    extProbeId: string;
    extProbeStartedAtMs: number;
  }): ProviderObservationEvidence[] {
    const out: ProviderObservationEvidence[] = [];
    const groupedBase = new Map<string, AttributedUsageReport[]>();
    for (const r of params.attributedReports) {
      if (r._fromSdkFallback) continue;
      const key = this.evidenceKey(r.sourceId, isUltraReport(r));
      const list = groupedBase.get(key) ?? [];
      list.push(r);
      groupedBase.set(key, list);
    }

    const groupedDirect = new Map<string, AttributedUsageReport[]>();
    for (const ext of params.directReports) {
      const key = this.evidenceKey(ext.sourceId, isUltraReport(ext));
      const list = groupedDirect.get(key) ?? [];
      list.push(ext);
      groupedDirect.set(key, list);
    }

    const groupedCombined = new Map<string, NormalizedUsageReport[]>();
    for (const r of params.combinedReports) {
      const key = this.evidenceKey(r.sourceId, isUltraReport(r));
      const list = groupedCombined.get(key) ?? [];
      list.push(r);
      groupedCombined.set(key, list);
    }

    const hasGroupConflict = (
      list: readonly AttributedUsageReport[],
      combinedList: readonly NormalizedUsageReport[],
    ): boolean => {
      if (hasConflictingUsageReports(combinedList)) return true;
      if (list.length <= 1) return false;
      const acctIds = new Set(
        list
          .map((r) => (r._accountId ?? r._entryId ?? "").trim().toLowerCase())
          .filter((v) => v.length > 0),
      );
      const emails = new Set(
        list.map((r) => r.accountLabel?.trim().toLowerCase() ?? "").filter((v) => v.length > 0),
      );
      const plans = new Set(
        list.map((r) => r.planLabel?.trim().toLowerCase() ?? "").filter((v) => v.length > 0),
      );
      const anyProtected = list.some((r) => isProtectedPaidCreditsReport(r));
      const anyAvailNormal = list.some(
        (r) => r.status === "available" && !isProtectedPaidCreditsReport(r),
      );
      return (
        acctIds.size > 1 ||
        emails.size > 1 ||
        plans.size > 1 ||
        (anyProtected && anyAvailNormal)
      );
    };

    // Unify overlapping windows across CLI + direct reports for the same non-conflicting key by
    // tightening to the stricter (higher usedPct) reading WITHOUT copying missing windows across
    // sources, so routing and rebound/wake agree (F2) while stale CLI cannot refresh direct probes (H1).
    const reconcileStricterWindows = (
      primary: readonly WindowSampleEvidence[],
      peerSets: readonly (readonly WindowSampleEvidence[])[],
    ): WindowSampleEvidence[] => {
      const merged = new Map<string, WindowSampleEvidence>();
      for (const w of primary) {
        merged.set(w.windowId, w);
      }
      for (const peer of peerSets) {
        for (const w of peer) {
          const cur = merged.get(w.windowId);
          if (cur && w.usedPct > cur.usedPct) {
            merged.set(w.windowId, w);
          }
        }
      }
      return Array.from(merged.values());
    };

    const allKeys = new Set<string>([...groupedBase.keys(), ...groupedDirect.keys()]);

    for (const key of allKeys) {
      const baseList = groupedBase.get(key) ?? [];
      const directList = groupedDirect.get(key) ?? [];
      const combinedList = groupedCombined.get(key) ?? [];
      const allForKey = [...baseList, ...directList];
      const conflicting = hasGroupConflict(allForKey, combinedList);

      const baseWindowSets: WindowSampleEvidence[][] = [];
      for (const r of baseList) {
        if (r.status !== "available") continue;
        baseWindowSets.push(
          canonicalizeWindowEvidence({
            provider: r.sourceId,
            windows: r.windows,
            ompGoogleUltra: isUltraReport(r),
            providerMeta: params.metaMap,
          }),
        );
      }
      const directWindowSets: WindowSampleEvidence[][] = [];
      for (const ext of directList) {
        if (ext.status !== "available") continue;
        directWindowSets.push(
          canonicalizeWindowEvidence({
            provider: ext.sourceId,
            windows: ext.windows,
            ompGoogleUltra: isUltraReport(ext),
            providerMeta: params.metaMap,
          }),
        );
      }

      for (const r of baseList) {
        if (r.status !== "available") continue;
        // Require explicit upstream observation time on CLI/supplement reports (H1, H2).
        const parsedObserved = r.observedAt ? Date.parse(r.observedAt) : Number.NaN;
        if (!Number.isFinite(parsedObserved)) continue;
        const ultra = isUltraReport(r);
        const meta = params.metaMap.get(r.sourceId);
        const isMetered =
          r.billingHint === "metered" ||
          meta?.billingMode === "metered" ||
          meta?.hasApiKeyEnv === true;
        const isFreeOrProtected =
          !ultra &&
          (isFreePlanReport(r) ||
            isProtectedPaidCreditsReport(r) ||
            this.knownProtectedProviders.has(r.sourceId));

        let accountKey: string | null = null;
        if (ultra) {
          accountKey = r._entryId
            ? hashAnonymousAccountId("omp", r._entryId)
            : this.ompUltraAccountKey;
        } else {
          const rawAcct = r._accountId ?? params.slotAccountIds.get(r.sourceId) ?? null;
          if (rawAcct) {
            accountKey = hashAnonymousAccountId("acct", rawAcct);
          } else if (r._entryId) {
            accountKey = hashAnonymousAccountId("acct", r._entryId);
          }
        }

        const rawWindows = canonicalizeWindowEvidence({
          provider: r.sourceId,
          windows: r.windows,
          ompGoogleUltra: ultra,
          providerMeta: params.metaMap,
        });
        const windows =
          !conflicting && directWindowSets.length > 0
            ? reconcileStricterWindows(rawWindows, directWindowSets)
            : rawWindows;
        const creditsState = isCodexFamily(r.sourceId, params.metaMap) && !isMetered
          ? getCodexCreditsState(r)
          : undefined;
        const creditsRemaining =
          creditsState === "positive" ? getCodexCreditsRemaining(r) : creditsState === "zero" ? 0 : null;
        out.push({
          provider: r.sourceId,
          accountKey,
          sourceKind: ultra && !r._entryId ? "omp_supplement" : "cli",
          probeId: params.baseProbeId,
          refreshSeq: params.refreshSeq,
          probeStartedAtMs: params.baseProbeStartedAtMs,
          observedAtMs: parsedObserved,
          isConflicting: conflicting,
          isMetered,
          isFreeOrProtected,
          hasPaidCredits: hasPaidSubscriptionCredits(r),
          ...(creditsState !== undefined ? { creditsState } : {}),
          ...(creditsRemaining !== null ? { creditsRemaining } : {}),
          ...(creditsState !== undefined ? { creditsObservedAtMs: parsedObserved } : {}),
          ...(ultra ? { ompGoogleUltra: true } : {}),
          authStatus: r.authStatus ?? "unknown",
          planLabel: r.planLabel,
          windows,
        });
      }

      for (const ext of directList) {
        if (ext.status !== "available") continue;
        const meta = params.metaMap.get(ext.sourceId);
        const isMetered =
          ext.billingHint === "metered" ||
          meta?.billingMode === "metered" ||
          meta?.hasApiKeyEnv === true;
        const isFreeOrProtected =
          isFreePlanReport(ext) ||
          isProtectedPaidCreditsReport(ext) ||
          this.knownProtectedProviders.has(ext.sourceId);
        const rawAcct = ext._accountId ?? params.slotAccountIds.get(ext.sourceId) ?? null;
        const accountKey = rawAcct ? hashAnonymousAccountId("acct", rawAcct) : null;
        const rawWindows = canonicalizeWindowEvidence({
          provider: ext.sourceId,
          windows: ext.windows,
          providerMeta: params.metaMap,
        });
        const windows =
          !conflicting && baseWindowSets.length > 0
            ? reconcileStricterWindows(rawWindows, baseWindowSets)
            : rawWindows;
        const extCreditsState = isCodexFamily(ext.sourceId, params.metaMap) && !isMetered
          ? getCodexCreditsState(ext)
          : undefined;
        const extCreditsRemaining =
          extCreditsState === "positive"
            ? getCodexCreditsRemaining(ext)
            : extCreditsState === "zero"
              ? 0
              : null;
        // Direct probes use `extProbeStartedAtMs` as conservative observation time (H1, H2).
        out.push({
          provider: ext.sourceId,
          accountKey,
          sourceKind: "direct_probe",
          probeId: params.extProbeId,
          refreshSeq: params.refreshSeq,
          probeStartedAtMs: params.extProbeStartedAtMs,
          observedAtMs: params.extProbeStartedAtMs,
          isConflicting: conflicting,
          isMetered,
          isFreeOrProtected,
          hasPaidCredits: hasPaidSubscriptionCredits(ext),
          ...(extCreditsState !== undefined ? { creditsState: extCreditsState } : {}),
          ...(extCreditsRemaining !== null ? { creditsRemaining: extCreditsRemaining } : {}),
          ...(extCreditsState !== undefined ? { creditsObservedAtMs: params.extProbeStartedAtMs } : {}),
          authStatus: ext.authStatus ?? "unknown",
          planLabel: ext.planLabel,
          windows,
        });
      }
    }

    return out;
  }

  private notifyListeners(kind: UsageCacheChangeKind, initialHydration = false): void {
    if (this.disposed) return;
    const event: UsageCacheChangeEvent = { kind, initialHydration };
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
      }
    }
  }

  private invalidateAntigravity(id?: string): void {
    this.antigravity?.invalidate(id);
    if (id) {
      this.latestEvidenceByKey.delete(id);
      return;
    }
    for (const [key, ev] of this.latestEvidenceByKey.entries()) {
      if (ev.sourceKind === "antigravity") {
        this.latestEvidenceByKey.delete(key);
      }
    }
  }

  private currentAntigravityReports(): NormalizedUsageReport[] {
    const host = this.hostProvidersCache;
    const slots = this.providerMetaCache;
    if (!this.antigravity || !host || !slots || this.providerMetaReadError ||
        isFamilyDisabled("better-paseo-antigravity", this.deps?.getDisabledFamilies?.())) {
      return [];
    }
    return this.antigravity.reports().filter(({ sourceId }) => {
      if (!host.availableProviders.has(sourceId) || host.disabledProviders.has(sourceId)) return false;
      const slot = slots.find(s => s.id === sourceId);
      return slot ? eligibleAntigravity(slot) : sourceId === "antigravity";
    });
  }

  peekOfficialAntigravityUsage(): NormalizedUsageReport | undefined {
    return this.currentAntigravityReports().find(report => report.sourceId === "antigravity");
  }

  async scheduleAntigravityRefresh(paseo: Paseo | null = this.paseoRef): Promise<void> {
    const ids = this.deps?.getAntigravityProviders?.() ?? [];
    if (!this.antigravity || this.disposed || !paseo || !ids.length) return;
    await this.requestAntigravity(paseo, {
      antigravityProviders: ids,
      backgroundAntigravity: true,
    });
  }

  private armAntigravityTimer(): void {
    if (this.antigravityTimer) clearTimeout(this.antigravityTimer);
    this.antigravityTimer = null;
    if (!this.antigravity || !this.periodicTimer || this.disposed) return;
    const ids = this.deps?.getAntigravityProviders?.() ?? [];
    const targets = ids.filter(isRouterAntigravity);
    if (!targets.length ||
        isFamilyDisabled("better-paseo-antigravity", this.deps?.getDisabledFamilies?.())) return;
    this.antigravityTimer = setTimeout(() => {
      this.antigravityTimer = null;
      void this.scheduleAntigravityRefresh();
    }, this.antigravity.nextRefreshDelay(targets));
    this.antigravityTimer.unref?.();
  }

  private requestAntigravity(
    paseo: Paseo | null, options?: AntigravityDemand,
    onReading?: (report: NormalizedUsageReport) => void,
  ): Promise<void> | undefined {
    const ids = options?.antigravityProviders;
    const agy = this.antigravity;
    if (!agy || !ids || this.disposed || (ids !== "all" && !ids.some(isRouterAntigravity))) return;
    if (isFamilyDisabled("better-paseo-antigravity", this.deps?.getDisabledFamilies?.())) {
      this.invalidateAntigravity();
      return;
    }
    const seq = this.invalidationSeq;
    const force = options?.forceAntigravity === true;
    const background = options?.backgroundAntigravity === true && !force;
    const release = background ? undefined : agy.beginVerification(ids);
    if (release) this.reportsRevision++;
    const started = performance.now();
    let timer: ReturnType<typeof setTimeout>;
    const discardOld = agy.onCatalogFailure(ids);
    // Catalog discovery and CLI work share one deadline, independent of caller patience.
    const ready = Promise.all([this.getHostProviders(paseo), this.getProviderMeta()]);
    return Promise.race([
      ready,
      new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), ANTIGRAVITY_RUN_MS); }),
    ])
      .then(async result => {
        clearTimeout(timer);
        if (seq !== this.invalidationSeq || this.disposed) return;
        if (!result || performance.now() - started >= ANTIGRAVITY_RUN_MS) {
          return discardOld();
        }
        if (this.providerMetaReadError ||
            isFamilyDisabled("better-paseo-antigravity", this.deps?.getDisabledFamilies?.())) {
          return this.invalidateAntigravity();
        }
        const [host] = result;
        // Include healthy stock providers synthesized from the live catalog after both reads settle.
        const meta = buildProviderMetaMap(this.peekProviderMeta());
        const targets = ids === "all" ? host.availableProviders : new Set(ids);
        const pending: Promise<void>[] = [];
        for (const id of targets) {
          if (!isRouterAntigravity(id)) continue;
          const slot = meta.get(id);
          const remaining = started + ANTIGRAVITY_RUN_MS - performance.now();
          if (!host.availableProviders.has(id) || host.disabledProviders.has(id) ||
              !slot || !eligibleAntigravity(slot) || remaining <= 0) {
            this.invalidateAntigravity(id);
            continue;
          }
          pending.push(agy.refresh(slot, force, background, remaining).then(report => {
            if (report) onReading?.(report);
          }));
        }
        release?.();
        await Promise.all(pending);
      })
      .catch(() => {
        if (seq === this.invalidationSeq) discardOld();
      })
      .finally(() => {
        clearTimeout(timer);
        release?.();
        if (release) this.reportsRevision++;
        this.armAntigravityTimer();
      });
  }

  // A caller owns its wait, never the shared probe. Keep only readings it saw finish in time.
  private waitForAntigravity(paseo: Paseo | null, options?: AntigravityDemand, budgetMs = ANTIGRAVITY_BUDGET_MS) {
    const until = performance.now() + Math.min(budgetMs, ANTIGRAVITY_BUDGET_MS);
    const verified: NormalizedUsageReport[] = [];
    const pending = this.requestAntigravity(paseo, options, report => {
      if (performance.now() < until) verified.push(report);
    });
    if (!pending) return;
    let timer: ReturnType<typeof setTimeout>;
    return Promise.race([
      pending,
      new Promise<void>(resolve => {
        timer = setTimeout(resolve, Math.max(0, until - performance.now()));
      }),
    ]).then(() => verified.slice()).finally(() => clearTimeout(timer));
  }

  private combinedUsage(verified?: readonly NormalizedUsageReport[]) {
    const extra = this.currentAntigravityReports().filter(
      (report) =>
        !verified ||
        verified.some(
          (v) =>
            v === report ||
            (v.sourceId === report.sourceId &&
              v.observedAt !== undefined &&
              v.observedAt === report.observedAt),
        ),
    );
    // A failed check may carry valid login metadata but cannot refresh quota.
    const baseTime = this.reports.some(r => r.status === "available") ? this.fetchedAtMs : 0;
    if (!extra.length) return { reports: this.reports, fetchedAtMs: baseTime };
    const ids = new Set(extra.map(r => r.sourceId));
    const base = this.isExpired() ? [] : this.reports.filter(r => !ids.has(r.sourceId));
    const available = extra.filter(r => r.status === "available");
    const extraTime = available.length ? Math.min(...available.map(r => Date.parse(r.observedAt!))) : 0;
    return {
      reports: [...base, ...extra],
      fetchedAtMs: base.some(r => r.status === "available") ? baseTime : extraTime,
    };
  }

  peekReports(): NormalizedUsageReport[] {
    return this.combinedUsage().reports;
  }

  getReportsRevision(): number {
    return this.reportsRevision;
  }

  peekUsageSnapshot(verified?: readonly NormalizedUsageReport[]): UsageSnapshot {
    const now = this.nowMs();
    const { reports, fetchedAtMs } = this.combinedUsage(verified);
    const age = fetchedAtMs > 0 ? now - fetchedAtMs : Number.POSITIVE_INFINITY;
    const slotAccountIds = new Map(this.slotAccountIds);
    for (const r of reports) {
      const id = this.antigravity?.identity(r.sourceId);
      if (id) slotAccountIds.set(r.sourceId, id);
    }
    return {
      reports: reports.slice(),
      fetchedAtMs,
      revision: this.reportsRevision,
      slotAccountIds,
      isFresh: reports.length > 0 && fetchedAtMs > 0 && age <= FRESH_TTL_MS,
      isExpired: reports.length === 0 || fetchedAtMs <= 0 || age > STALE_TTL_MS,
    };
  }

  // Display the expected route while the host cache is usable. Only a dispatch can
  // force a fresh upstream credits probe, and it must still enforce the 60s limit.
  peekUsageForDisplay() {
    const usageSnapshot = this.peekUsageSnapshot();
    return {
      usageSnapshot,
      displayCredits: {
        creditsBurnStale: usageSnapshot.isExpired ||
          this.nowMs() - usageSnapshot.fetchedAtMs > STALE_TTL_MS - 15_000,
        creditsBurnFreshTtlMs: Number.POSITIVE_INFINITY,
      },
    };
  }

  peekHostProviders(): HostProvidersState {
    if (this.hostProvidersCache) return this.hostProvidersCache;
    return {
      availableProviders: new Set<string>(),
      disabledProviders: new Set<string>(),
      catalog: [],
      snapshotLoaded: false,
      catalogSource: "none",
    };
  }

  isHostProvidersStale(maxAgeMs = HOST_PROVIDERS_TTL_MS): boolean {
    if (!this.hostProvidersCache || this.hostProvidersFetchedAtMs <= 0) return true;
    const degraded =
      this.hostProvidersCache.catalogSource !== "snapshot" ||
      this.hostProvidersCache.availableProviders.size === 0 ||
      this.hostProvidersCache.catalog.some(
        (c) => c.available && !c.disabled && c.models.length === 0,
      );
    const effectiveTtl = degraded ? Math.min(5_000, maxAgeMs) : maxAgeMs;
    return this.nowMs() - this.hostProvidersFetchedAtMs > effectiveTtl;
  }

  scheduleBackgroundHostProvidersRefresh(paseo: Paseo | null = this.paseoRef): void {
    if (this.disposed || this.inFlightHostProviders || !paseo) return;
    void this.getHostProviders(paseo).catch(() => {});
  }

  peekCodexFastPrevState(): boolean | undefined {
    return this.lastCodexFastOn;
  }

  peekCodexFastPrevStateByProvider(): Record<string, boolean> {
    return { ...this.lastCodexFastOnByProvider };
  }

  private mergeProviderMetaWithRuntime(
    configMeta: readonly ProviderRuntimeMeta[],
  ): ProviderRuntimeMeta[] {
    const byId = new Map<string, ProviderRuntimeMeta>();
    const reportById = new Map<string, NormalizedUsageReport>();
    const reportCounts = new Map<string, number>();
    // Do not let invalidated/unfetched runtime reports or conflicting duplicates overwrite disk metadata.
    const { reports, fetchedAtMs } = this.combinedUsage();
    if (this.fetchedAtMs > 0 || fetchedAtMs > 0) {
      for (const r of reports) {
        reportCounts.set(r.sourceId, (reportCounts.get(r.sourceId) ?? 0) + 1);
      }
      for (const r of reports) {
        if ((reportCounts.get(r.sourceId) ?? 0) === 1) {
          reportById.set(r.sourceId, r);
        }
      }
    }

    const disabledFamilies = this.deps?.getDisabledFamilies?.();
    for (const item of configMeta) {
      const report = reportById.get(item.id);
      const defaultInspection =
        !item.isolatedHomePath && (item.baseFamily === "codex" || item.baseFamily === "claude")
          ? this.defaultHomeApiKeys.get(item.baseFamily)
          : undefined;
      const detectedSlot =
        this.refreshDetectedApiKeySlots.get(item.id) ??
        (!item.isolatedHomePath && (item.baseFamily === "codex" || item.baseFamily === "claude")
          ? this.refreshDetectedApiKeySlots.get(item.baseFamily)
          : undefined);
      const detectedMidTtl = detectedSlot !== undefined;
      const hasApiKeyEnv =
        item.hasApiKeyEnv || defaultInspection?.isApiKey === true || detectedMidTtl;
      const billingMode = hasApiKeyEnv ? "metered" : item.billingMode;
      const missingApiKeyCredentials =
        !item.hasApiKeyEnv &&
        ((defaultInspection?.isApiKey === true && !defaultInspection.hasCredentials) ||
          detectedSlot?.hasCredentials === false);
      // Never let a stale cached `authenticated` usage report overwrite explicit disk `unauthenticated` (P1 #8).
      const resolvedAuthStatus =
        item.authStatus === "unauthenticated" || missingApiKeyCredentials
          ? "unauthenticated"
          : hasApiKeyEnv
            ? "authenticated"
            : report?.authStatus && report.authStatus !== "unknown"
              ? report.authStatus
              : item.authStatus;
      byId.set(item.id, {
        ...item,
        billingMode,
        hasApiKeyEnv,
        accountLabel: hasApiKeyEnv ? null : (report?.accountLabel ?? item.accountLabel ?? null),
        accountKey: hasApiKeyEnv ? null : this.getStableAccountKey(item.id),
        authStatus: resolvedAuthStatus,
        familyDisabledOnHost:
          item.familyDisabledOnHost ?? isFamilyDisabled(item.baseFamily, disabledFamilies),
      });
    }

    for (const cat of this.hostProvidersCache?.catalog ?? []) {
      if (cat.id === SMART_ROUTER_PROVIDER_ID || byId.has(cat.id)) continue;
      // Only synthesize built-in providers from catalog; never guess a custom slot's baseFamily
      // from its name prefix when config metadata is missing or unreadable (P0 #1).
      if (!RESERVED_PROVIDER_IDS.has(cat.id)) continue;
      if (cat.id === "antigravity" && this.providerMetaReadError) continue;
      const report = reportById.get(cat.id);
      const baseFamily = inferBaseFamilyFromId(cat.id);
      const defaultInspection =
        cat.id === "codex" || cat.id === "claude" ? this.defaultHomeApiKeys.get(cat.id) : undefined;
      const detectedSlot = this.refreshDetectedApiKeySlots.get(cat.id);
      const detectedMidTtl = detectedSlot !== undefined;
      const hasApiKeyEnv = defaultInspection?.isApiKey === true || detectedMidTtl;
      const missingApiKeyCredentials =
        (defaultInspection?.isApiKey === true && !defaultInspection.hasCredentials) ||
        detectedSlot?.hasCredentials === false;
      byId.set(cat.id, {
        id: cat.id,
        label: cat.label || cat.id,
        extendsProvider: null,
        baseFamily,
        enabled: !cat.disabled,
        isCustomProfile: false,
        billingMode: hasApiKeyEnv ? "metered" : "subscription",
        hasApiKeyEnv,
        baseUrlHost: null,
        isolatedHomePath: null,
        authStatus: missingApiKeyCredentials
          ? "unauthenticated"
          : hasApiKeyEnv
            ? "authenticated"
            : (report?.authStatus ?? (cat.available ? "authenticated" : "unknown")),
        accountLabel: hasApiKeyEnv ? null : (report?.accountLabel ?? null),
        accountKey: hasApiKeyEnv ? null : this.getStableAccountKey(cat.id),
        familyDisabledOnHost: isFamilyDisabled(baseFamily, disabledFamilies),
      });
    }

    // Even when host provider catalog has not loaded or failed, never drop detected default-home
    // API key billing classification for built-in codex/claude under fail-open subscription policies.
    for (const family of ["codex", "claude"] as const) {
      if (byId.has(family)) continue;
      const defaultInspection = this.defaultHomeApiKeys.get(family);
      const detectedSlot = this.refreshDetectedApiKeySlots.get(family);
      const hasApiKeyEnv = defaultInspection?.isApiKey === true || detectedSlot !== undefined;
      if (!hasApiKeyEnv) continue;
      const missingApiKeyCredentials =
        (defaultInspection?.isApiKey === true && !defaultInspection.hasCredentials) ||
        detectedSlot?.hasCredentials === false;
      byId.set(family, {
        id: family,
        label: family,
        extendsProvider: null,
        baseFamily: family,
        enabled: !(this.hostProvidersCache?.disabledProviders.has(family) ?? false),
        isCustomProfile: false,
        billingMode: "metered",
        hasApiKeyEnv: true,
        baseUrlHost: null,
        isolatedHomePath: null,
        authStatus: missingApiKeyCredentials ? "unauthenticated" : "authenticated",
        accountLabel: null,
        familyDisabledOnHost: isFamilyDisabled(family, disabledFamilies),
      });
    }

    return Array.from(byId.values());
  }

  peekProviderMeta(): ProviderRuntimeMeta[] {
    return this.mergeProviderMetaWithRuntime(this.providerMetaCache ?? []);
  }

  peekProviderMetaUnavailable(): boolean {
    return this.providerMetaReadError;
  }

  peekKnownProtectedProviders(): Set<string> {
    return new Set(this.knownProtectedProviders);
  }

  async getKnownProtectedProviders(): Promise<Set<string>> {
    if (!this.stateLoaded) {
      await this.loadState();
    }
    return new Set(this.knownProtectedProviders);
  }

  peekKnownCreditsProviders(): Set<string> {
    return new Set(this.knownCreditsProviders);
  }

  async getKnownCreditsProviders(): Promise<Set<string>> {
    if (!this.stateLoaded) {
      await this.loadState();
    }
    return new Set(this.knownCreditsProviders);
  }

  getSlotResolvedAccountId(providerId: string): string | null {
    if (this.antigravity && isAntigravityProvider(providerId)) {
      return this.currentAntigravityReports().some(r => r.sourceId === providerId)
        ? this.antigravity.identity(providerId) : null;
    }
    return this.slotAccountIds.get(providerId) ?? null;
  }

  async forgetProviderState(providerId: string): Promise<void> {
    if (!this.stateLoaded) {
      await this.loadState();
    }
    if (this.disposed) return;
    this.antigravity?.invalidate(providerId);
    const removedProtected = this.knownProtectedProviders.delete(providerId);
    const removedCredits = this.knownCreditsProviders.delete(providerId);
    const removedLastAccountKey = this.lastKnownAccountKeyByProvider.delete(providerId);
    const removedDirectBalance = this.directProbeBalances.delete(providerId);
    const removedFast = Object.hasOwn(this.lastCodexFastOnByProvider, providerId);
    if (removedFast) {
      delete this.lastCodexFastOnByProvider[providerId];
    }
    const clearedLegacyFast = providerId === "codex" && this.lastCodexFastOn !== undefined;
    if (clearedLegacyFast) {
      this.lastCodexFastOn = undefined;
    }
    this.slotAccountIds.delete(providerId);
    this.codexExtrasCache.delete(providerId);
    this.latestEvidenceByKey.delete(providerId);
    if (providerId === "omp") {
      this.ompUltraAccountKey = null;
      this.latestEvidenceByKey.delete("omp/google-ai-ultra");
    }
    this.refreshDetectedApiKeySlots.delete(providerId);
    if (providerId === "codex" || providerId === "claude") {
      this.defaultHomeApiKeys.delete(providerId);
    }
    this.reports = this.reports.filter((r) => r.sourceId !== providerId);
    this.notifyProviderForget(providerId);
    if (
      removedProtected ||
      removedCredits ||
      removedLastAccountKey ||
      removedDirectBalance ||
      removedFast ||
      clearedLegacyFast
    ) {
      await this.persistState();
    }
  }

  private shouldInspectDefaultHomes(): boolean {
    return (
      Boolean(this.deps?.homeOverride) ||
      (!this.deps?.readProviderMeta && !this.deps?.readProviderMetaResult)
    );
  }

  /**
   * Fast local-file-only re-check of Codex/Claude credential files (no subprocesses).
   * Detects BOTH mid-TTL API key switches AND subscription account switches (or missing Codex
   * disk identity on credits-authorized slots) across default and custom isolated homes,
   * purging stale reports/evidence and revoking credits authorization immediately.
   */
  async refreshDefaultHomeApiKeys(options?: {
    creditsProviders?: Iterable<string>;
  }): Promise<{
    verified: boolean;
    accountKeysByProvider: Record<string, string | null>;
    revocationSeqByProvider: Record<string, number>;
  }> {
    const unverified = {
      verified: false,
      accountKeysByProvider: {} as Record<string, string | null>,
      revocationSeqByProvider: {} as Record<string, number>,
    };
    if (this.disposed) return unverified;
    const creditsProvidersSet = new Set(options?.creditsProviders ?? []);
    for (const id of creditsProvidersSet) this.creditsCheckedProviders.add(id);

    // Load provider metadata before inspecting disk homes so custom CODEX_HOME / CLAUDE_CONFIG_DIR
    // mappings on default slots are never bypassed on cold start (#11).
    if (
      this.providerMetaCache === null &&
      (this.deps?.readProviderMetaResult || this.deps?.readProviderMeta)
    ) {
      await this.getProviderMeta().catch(() => []);
      if (this.disposed) return unverified;
    }
    if (!this.stateLoaded) {
      await this.loadState();
    }
    if (this.disposed || !this.stateLoaded || this.stateLoadFailed) return unverified;

    const inspectDefaultHomes = this.shouldInspectDefaultHomes();
    const customSlots = (this.providerMetaCache ?? []).filter(
      (m) =>
        m.isCustomProfile &&
        Boolean(m.isolatedHomePath) &&
        (m.baseFamily === "codex" || m.baseFamily === "claude"),
    );
    if (!inspectDefaultHomes && customSlots.length === 0) {
      const revocationSeqByProvider: Record<string, number> = {};
      for (const id of creditsProvidersSet) {
        revocationSeqByProvider[id] = this.revocationSeqByProvider.get(id) ?? 0;
      }
      return { verified: true, accountKeysByProvider: {}, revocationSeqByProvider };
    }

    const startInvalidationSeq = this.invalidationSeq;
    const inspectSeq = ++this.defaultHomeInspectSeq;
    const homeOverride = this.deps?.homeOverride;

    const defaultCodexMeta = this.providerMetaCache?.find((m) => m.id === "codex");
    const defaultClaudeMeta = this.providerMetaCache?.find((m) => m.id === "claude");

    const [codexInspection, claudeInspection, defaultCodexIdentity, defaultClaudeIdentity, customIdentities] =
      await Promise.all([
        inspectDefaultHomes
          ? inspectDefaultHomeApiKey("codex", { homeOverride }).catch(() => ({
              isApiKey: false,
              hasCredentials: false,
            }))
          : Promise.resolve(null),
        inspectDefaultHomes
          ? inspectDefaultHomeApiKey("claude", { homeOverride }).catch(() => ({
              isApiKey: false,
              hasCredentials: false,
            }))
          : Promise.resolve(null),
        inspectDefaultHomes || defaultCodexMeta?.isolatedHomePath
          ? readCodexHomeIdentity(
              resolveDefaultCodexHomePath({
                configuredPath: defaultCodexMeta?.isolatedHomePath,
                homeOverride,
              }),
              { allowSymlink: !defaultCodexMeta?.isolatedHomePath, homeOverride },
            ).catch(() => null)
          : Promise.resolve(undefined),
        inspectDefaultHomes || defaultClaudeMeta?.isolatedHomePath
          ? (() => {
              const target = resolveDefaultClaudeConfigTarget({
                configuredPath: defaultClaudeMeta?.isolatedHomePath,
                homeOverride,
              });
              return readClaudeHomeIdentity(target.dir, {
                isDefaultHome: target.isDefaultHome,
                homeOverride,
                allowSymlink: !defaultClaudeMeta?.isolatedHomePath,
              }).catch(() => null);
            })()
          : Promise.resolve(undefined),
        Promise.all(
          customSlots.map(async (slot) => {
            const identity =
              slot.baseFamily === "codex"
                ? await readCodexHomeIdentity(slot.isolatedHomePath!, { homeOverride }).catch(
                    () => null,
                  )
                : await readClaudeHomeIdentity(slot.isolatedHomePath!, {
                    isDefaultHome: false,
                    homeOverride,
                  }).catch(() => null);
            return { slotId: slot.id, family: slot.baseFamily as "codex" | "claude", identity };
          }),
        ),
      ]);
    if (
      this.disposed ||
      startInvalidationSeq !== this.invalidationSeq ||
      inspectSeq < this.defaultHomeInspectSeq
    ) {
      return unverified;
    }

    let stateChanged = false;
    let reportsPurged = false;
    const purgeSlotReportsAndFast = (slotId: string) => {
      const prevLen = this.reports.length;
      this.reports = this.reports.filter((r) => r.sourceId !== slotId);
      if (this.reports.length !== prevLen) reportsPurged = true;
      this.latestEvidenceByKey.delete(slotId);
      if (this.directProbeBalances.delete(slotId)) stateChanged = true;
      if (Object.hasOwn(this.lastCodexFastOnByProvider, slotId)) {
        delete this.lastCodexFastOnByProvider[slotId];
        stateChanged = true;
      }
      if (slotId === "codex" && this.lastCodexFastOn !== undefined) {
        this.lastCodexFastOn = undefined;
        stateChanged = true;
      }
    };

    if (inspectDefaultHomes && codexInspection && claudeInspection) {
      const updates: Array<["codex" | "claude", DefaultHomeApiKeyInspection]> = [
        ["codex", codexInspection],
        ["claude", claudeInspection],
      ];
      for (const [family, inspection] of updates) {
        this.defaultHomeApiKeys.set(family, inspection);
        const configItem = this.providerMetaCache?.find((m) => m.id === family);
        if (configItem?.isolatedHomePath) continue;
        if (inspection.isApiKey) {
          purgeSlotReportsAndFast(family);
          this.slotAccountIds.delete(family);
          this.diskConfirmedAccountSlots.delete(family);
          this.diskIdentityMissingSlots.add(family);
          this.diskIdentityRevokedSlots.add(family);
        } else {
          this.refreshDetectedApiKeySlots.delete(family);
        }
      }
    }

    const identityChecks: Array<{
      slotId: string;
      family: "codex" | "claude";
      identity: LocalAccountIdentity | null;
    }> = [...customIdentities];
    if (defaultCodexIdentity !== undefined) {
      identityChecks.push({ slotId: "codex", family: "codex", identity: defaultCodexIdentity });
    }
    if (defaultClaudeIdentity !== undefined) {
      identityChecks.push({ slotId: "claude", family: "claude", identity: defaultClaudeIdentity });
    }

    const revokedSlots: string[] = [];
    const accountKeysByProvider: Record<string, string | null> = {};
    const revocationSeqByProvider: Record<string, number> = {};
    for (const { slotId, family, identity } of identityChecks) {
      if (identity?.claudeExtraUsage === "enabled" && !this.knownProtectedProviders.has(slotId)) {
        this.knownProtectedProviders.add(slotId);
        stateChanged = true;
      }
      if (identity?.isApiKey) {
        purgeSlotReportsAndFast(slotId);
        this.slotAccountIds.delete(slotId);
        this.diskConfirmedAccountSlots.delete(slotId);
        this.diskIdentityMissingSlots.add(slotId);
        this.diskIdentityRevokedSlots.add(slotId);
        accountKeysByProvider[slotId] = null;
        revocationSeqByProvider[slotId] = this.revocationSeqByProvider.get(slotId) ?? 0;
        continue;
      }
      if (identity?.accountId) {
        this.diskConfirmedAccountSlots.add(slotId);
        this.diskIdentityMissingSlots.delete(slotId);
        this.diskIdentityRevokedSlots.delete(slotId);
        const nextAcctKey = hashAnonymousAccountId("acct", identity.accountId);
        const prevCachedId = this.slotAccountIds.get(slotId) ?? null;
        const prevCachedKey = prevCachedId ? hashAnonymousAccountId("acct", prevCachedId) : null;
        const prevPersistedKey = this.lastKnownAccountKeyByProvider.get(slotId) ?? null;
        const switched =
          (prevCachedKey !== null && prevCachedKey !== nextAcctKey) ||
          (prevPersistedKey !== null && prevPersistedKey !== nextAcctKey);
        this.slotAccountIds.set(slotId, identity.accountId);
        accountKeysByProvider[slotId] = nextAcctKey;
        if (switched) {
          this.lastKnownAccountKeyByProvider.set(slotId, nextAcctKey);
          purgeSlotReportsAndFast(slotId);
          this.bumpRevocationSeq(slotId);
          if (!this.revokedCreditsBurnProviders.has(slotId)) {
            this.revokedCreditsBurnProviders.add(slotId);
            stateChanged = true;
          }
          revokedSlots.push(slotId);
          stateChanged = true;
        }
        revocationSeqByProvider[slotId] = this.revocationSeqByProvider.get(slotId) ?? 0;
      } else if (
        family === "codex" &&
        (this.diskConfirmedAccountSlots.has(slotId) || creditsProvidersSet.has(slotId))
      ) {
        const hadPriorIdentity =
          this.diskConfirmedAccountSlots.has(slotId) ||
          this.lastKnownAccountKeyByProvider.has(slotId) ||
          this.slotAccountIds.has(slotId);
        const hadCached =
          this.slotAccountIds.delete(slotId) ||
          this.latestEvidenceByKey.has(slotId) ||
          this.reports.some((r) => r.sourceId === slotId);
        this.diskConfirmedAccountSlots.delete(slotId);
        this.diskIdentityMissingSlots.add(slotId);
        if (hadPriorIdentity) {
          this.diskIdentityRevokedSlots.add(slotId);
        }
        accountKeysByProvider[slotId] = null;
        revocationSeqByProvider[slotId] = this.revocationSeqByProvider.get(slotId) ?? 0;
        if (hadCached) {
          purgeSlotReportsAndFast(slotId);
          stateChanged = true;
        }
      } else {
        accountKeysByProvider[slotId] = null;
        revocationSeqByProvider[slotId] = this.revocationSeqByProvider.get(slotId) ?? 0;
      }
    }

    if (reportsPurged) {
      this.reportsRevision += 1;
      if (this.reports.length === 0) this.fetchedAtMs = 0;
      this.lastReportsFingerprint = fingerprintUsageReports(this.reports);
    }
    for (const slotId of revokedSlots) {
      this.notifyProviderForget(slotId);
      this.notifyCreditsAuthRevoked(slotId);
    }
    if (stateChanged) {
      await this.persistState();
    }
    return { verified: true, accountKeysByProvider, revocationSeqByProvider };
  }

  async getProviderMeta(forceRefresh = false): Promise<ProviderRuntimeMeta[]> {
    const now = this.nowMs();
    if (
      !forceRefresh &&
      this.providerMetaCache !== null &&
      now - this.providerMetaFetchedAtMs <= HOST_PROVIDERS_TTL_MS
    ) {
      return this.mergeProviderMetaWithRuntime(this.providerMetaCache);
    }
    if (
      this.inFlightProviderMeta &&
      this.inFlightProviderMetaInvalidationSeq === this.invalidationSeq &&
      (!forceRefresh || this.inFlightProviderMetaForce)
    ) {
      return this.inFlightProviderMeta;
    }

    const startInvalidationSeq = this.invalidationSeq;
    const startDetectSeq = this.apiKeyDetectionSeq;
    const inspectSeq = ++this.defaultHomeInspectSeq;
    const epoch = ++this.providerMetaEpoch;
    const disabledFamilies = this.deps?.getDisabledFamilies?.();
    let run: Promise<ProviderRuntimeMeta[]> | null = null;
    run = (async () => {
      const shouldInspectDefaultHomes = this.shouldInspectDefaultHomes();
      let nextMeta: ProviderRuntimeMeta[];
      let nextReadError: boolean;
      if (this.deps?.readProviderMetaResult) {
        const res = await this.deps
          .readProviderMetaResult()
          .catch(() => ({ meta: [], readError: true }));
        nextMeta = res.meta;
        nextReadError = res.readError;
      } else if (this.deps?.readProviderMeta) {
        try {
          nextMeta = await this.deps.readProviderMeta();
          nextReadError = false;
        } catch {
          nextMeta = [];
          nextReadError = true;
        }
      } else {
        const res = await readHostProviderMetaResult({
          disabledFamilies,
          homeOverride: this.deps?.homeOverride,
        }).catch(() => ({
          meta: [],
          readError: true,
        }));
        nextMeta = res.meta;
        nextReadError = res.readError;
      }
      const defaultHomeInspections = shouldInspectDefaultHomes
        ? await Promise.all([
            inspectDefaultHomeApiKey("codex", { homeOverride: this.deps?.homeOverride }).catch(
              () => ({ isApiKey: false, hasCredentials: false }),
            ),
            inspectDefaultHomeApiKey("claude", { homeOverride: this.deps?.homeOverride }).catch(
              () => ({ isApiKey: false, hasCredentials: false }),
            ),
          ])
        : null;

      // Guard against stale/error reads resolving after invalidation or a newer force refresh.
      if (epoch < this.providerMetaEpoch || startInvalidationSeq !== this.invalidationSeq) {
        if (this.inFlightProviderMeta && this.inFlightProviderMeta !== run) {
          return this.inFlightProviderMeta;
        }
        return this.mergeProviderMetaWithRuntime(this.providerMetaCache ?? []);
      }

      if (defaultHomeInspections) {
        if (inspectSeq >= this.defaultHomeInspectSeq) {
          this.defaultHomeApiKeys.set("codex", defaultHomeInspections[0]);
          this.defaultHomeApiKeys.set("claude", defaultHomeInspections[1]);
        }
      } else {
        this.defaultHomeApiKeys.clear();
      }
      for (const [slotId, entry] of this.refreshDetectedApiKeySlots.entries()) {
        if (entry.seq <= startDetectSeq) {
          this.refreshDetectedApiKeySlots.delete(slotId);
        }
      }

      if (nextReadError) this.invalidateAntigravity();
      for (const previous of this.providerMetaCache ?? []) {
        if (!isRouterAntigravity(previous.id)) continue;
        const next = nextMeta.find(slot => slot.id === previous.id);
        if (!next || !eligibleAntigravity(next) || previous.isolatedHomePath !== next.isolatedHomePath) {
          this.invalidateAntigravity(previous.id);
        }
      }
      this.providerMetaCache = nextMeta;
      this.providerMetaReadError = nextReadError;
      this.providerMetaFetchedAtMs = this.nowMs();
      return this.mergeProviderMetaWithRuntime(this.providerMetaCache);
    })().finally(() => {
      if (this.inFlightProviderMeta === run) {
        this.inFlightProviderMeta = null;
        this.inFlightProviderMetaForce = false;
        this.inFlightProviderMetaInvalidationSeq = -1;
      }
    });

    this.inFlightProviderMeta = run;
    this.inFlightProviderMetaForce = forceRefresh;
    this.inFlightProviderMetaInvalidationSeq = startInvalidationSeq;
    return run;
  }

  /**
   * Explicitly forgets persisted rebound/capability state for a single provider slot when an
   * account login, logout, switch, or deletion occurs (F7). Separated from cache invalidation
   * so startup/settings reloads never wipe unrelated subscriptions' persisted high-water marks.
   */
  forgetAccountState(providerId: string): void {
    this.latestEvidenceByKey.delete(providerId);
    if (providerId === "omp") {
      this.ompUltraAccountKey = null;
      this.latestEvidenceByKey.delete("omp/google-ai-ultra");
    }
    this.notifyProviderForget(providerId);
  }

  invalidateHostProviders(changedProviderId?: string): void {
    this.antigravity?.invalidate(changedProviderId);
    this.invalidationSeq += 1;
    this.usageEpoch += 1;
    this.providerMetaEpoch += 1;
    this.hostProvidersEpoch += 1;
    this.reportsRevision += 1;
    this.hostProvidersCache = null;
    this.hostProvidersFetchedAtMs = 0;
    this.lastHostProvidersFingerprint = null;
    this.providerMetaCache = null;
    this.providerMetaReadError = false;
    this.providerMetaFetchedAtMs = 0;
    this.fetchedAtMs = 0;
    this.lastReportsFingerprint = null;
    if (changedProviderId) {
      this.reports = this.reports.filter((r) => r.sourceId !== changedProviderId);
      this.slotAccountIds.delete(changedProviderId);
      this.latestEvidenceByKey.delete(changedProviderId);
      if (changedProviderId === "omp") {
        this.ompUltraAccountKey = null;
        this.latestEvidenceByKey.delete("omp/google-ai-ultra");
      }
      this.refreshDetectedApiKeySlots.delete(changedProviderId);
      if (changedProviderId === "codex" || changedProviderId === "claude") {
        this.defaultHomeApiKeys.delete(changedProviderId);
      }
    } else {
      // Global invalidation purges in-memory cached reports without wiping persisted high-water
      // state across restarts/settings updates (P1 #10, F7).
      this.reports = [];
      this.slotAccountIds.clear();
      this.ompUltraAccountKey = null;
      this.latestEvidenceByKey.clear();
      this.defaultHomeApiKeys.clear();
      this.refreshDetectedApiKeySlots.clear();
    }
  }

  isStale(maxAgeMs = FRESH_TTL_MS): boolean {
    if (this.reports.length === 0 || this.fetchedAtMs <= 0) return true;
    return this.nowMs() - this.fetchedAtMs > maxAgeMs;
  }

  isExpired(): boolean {
    return this.isStale(STALE_TTL_MS);
  }

  scheduleBackgroundRefresh(delayMs = 200): void {
    if (this.disposed || this.inFlightUsage || this.backgroundRefreshTimer) return;
    this.backgroundRefreshTimer = setTimeout(() => {
      this.backgroundRefreshTimer = null;
      if (this.disposed) return;
      void this.refreshUsage(this.paseoRef, { forceRefresh: false }).catch(() => {});
    }, delayMs);
    this.backgroundRefreshTimer.unref?.();
  }

  startBackgroundWarmup(): void {
    if (this.periodicTimer || this.disposed) return;
    void this.loadState();
    // Delay initial probe briefly so daemon plugin discovery completes before querying usage.
    this.warmupTimer = setTimeout(() => {
      this.warmupTimer = null;
      if (this.disposed) return;
      void this.scheduleAntigravityRefresh();
      void this.refreshUsage(this.paseoRef, { forceRefresh: false }).catch(() => {});
    }, 1_500);
    this.warmupTimer.unref?.();
    this.periodicTimer = setInterval(() => {
      if (this.disposed) return;
      void this.refreshUsage(this.paseoRef, { forceRefresh: false }).catch(() => {});
    }, 3 * 60_000);
    this.periodicTimer.unref?.();
  }

  dispose(): void {
    this.disposed = true;
    this.antigravity?.invalidate();
    if (this.antigravityTimer) clearTimeout(this.antigravityTimer);
    this.antigravityTimer = null;
    if (this.warmupTimer) {
      clearTimeout(this.warmupTimer);
      this.warmupTimer = null;
    }
    if (this.backgroundRefreshTimer) {
      clearTimeout(this.backgroundRefreshTimer);
      this.backgroundRefreshTimer = null;
    }
    if (this.periodicTimer) {
      clearInterval(this.periodicTimer);
      this.periodicTimer = null;
    }
    this.listeners.clear();
    this.observationListeners.clear();
    this.refreshCycleListeners.clear();
    this.forgetListeners.clear();
    this.creditsRevokedListeners.clear();
  }

  getLastFetchedAtIso(): string | null {
    const { fetchedAtMs } = this.combinedUsage();
    return fetchedAtMs > 0 ? new Date(fetchedAtMs).toISOString() : null;
  }

  async getCodexFastPrevState(): Promise<boolean | undefined> {
    if (!this.stateLoaded) {
      await this.loadState();
    }
    return this.lastCodexFastOn;
  }

  async getCodexFastPrevStateByProvider(): Promise<Record<string, boolean>> {
    if (!this.stateLoaded) {
      await this.loadState();
    }
    return { ...this.lastCodexFastOnByProvider };
  }

  private persistState(): Promise<void> {
    if (this.disposed || this.stateLoadFailed) return Promise.resolve();
    const key = this.resolvedStatePath;
    if (STATE_PATH_LATEST_OWNER.get(key) !== this.instanceOwner) {
      return Promise.resolve();
    }
    const write = async () => {
      if (this.disposed || STATE_PATH_LATEST_OWNER.get(key) !== this.instanceOwner) return;
      try {
        await mkdir(dirname(this.statePath), { recursive: true, mode: 0o700 });
        if (this.disposed || STATE_PATH_LATEST_OWNER.get(key) !== this.instanceOwner) return;
        const tmp = `${this.statePath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
        const directProbeBalancesObj: Record<string, DirectProbeBalanceRecord> = {};
        for (const [k, v] of this.directProbeBalances.entries()) {
          directProbeBalancesObj[k] = v;
        }
        const lastKnownAccountKeyObj: Record<string, string> = {};
        for (const [k, v] of this.lastKnownAccountKeyByProvider.entries()) {
          lastKnownAccountKeyObj[k] = v;
        }
        const payload = JSON.stringify(
          {
            lastCodexFastOn: this.lastCodexFastOn,
            lastCodexFastOnByProvider: this.lastCodexFastOnByProvider,
            protectedProviders: Array.from(this.knownProtectedProviders).sort(),
            creditsProviders: Array.from(this.knownCreditsProviders).sort(),
            revokedCreditsBurnProviders: Array.from(this.revokedCreditsBurnProviders).sort(),
            lastKnownAccountKeyByProvider: lastKnownAccountKeyObj,
            directProbeBalances: directProbeBalancesObj,
            updatedAt: new Date(this.nowMs()).toISOString(),
          },
          null,
          2,
        );
        let handle: Awaited<ReturnType<typeof open>> | null = null;
        try {
          handle = await open(tmp, "wx", 0o600);
          await handle.writeFile(payload, "utf8");
          await handle.close();
          handle = null;
          if (this.disposed || STATE_PATH_LATEST_OWNER.get(key) !== this.instanceOwner) {
            await rm(tmp, { force: true }).catch(() => {});
            return;
          }
          await rename(tmp, this.statePath);
        } catch {
          if (handle) await handle.close().catch(() => {});
          await rm(tmp, { force: true }).catch(() => {});
        }
      } catch {
      }
    };
    const prev = STATE_PATH_WRITE_CHAINS.get(key) ?? Promise.resolve();
    const chained = prev.then(write, write);
    const tail = chained.then(
      () => {
        if (STATE_PATH_WRITE_CHAINS.get(key) === tail) {
          STATE_PATH_WRITE_CHAINS.delete(key);
        }
      },
      () => {
        if (STATE_PATH_WRITE_CHAINS.get(key) === tail) {
          STATE_PATH_WRITE_CHAINS.delete(key);
        }
      },
    );
    STATE_PATH_WRITE_CHAINS.set(key, tail);
    return chained;
  }

  async rememberCodexFastPace(decision: CodexFastDecision, providerId: string): Promise<void> {
    // A temporary billing override must not change the slot's weekly hysteresis.
    if (decision.reason === "credits_burn_no_fast" || decision.reason === "disabled") return;
    const { fastOn } = decision;
    if (!this.stateLoaded) {
      await this.loadState();
    }
    if (this.disposed) return;
    const sameLegacy = providerId !== "codex" || this.lastCodexFastOn === fastOn;
    const sameProvider = this.lastCodexFastOnByProvider[providerId] === fastOn;
    if (sameLegacy && sameProvider) return;
    // Never write a custom slot's Fast state into the legacy default-Codex `lastCodexFastOn` field (#14).
    if (providerId === "codex") {
      this.lastCodexFastOn = fastOn;
    }
    this.lastCodexFastOnByProvider[providerId] = fastOn;
    this.notifyListeners("codex_fast", false);
    await this.persistState();
  }

  private async loadState(): Promise<void> {
    if (this.stateLoaded) return;
    if (this.stateLoadPromise) {
      await this.stateLoadPromise;
      return;
    }
    const run = (async () => {
      try {
        const raw = await readFile(this.statePath, "utf8");
        const parsed = routerStateSchema.safeParse(JSON.parse(raw));
        if (parsed.success) {
          let changed = false;
          if (typeof parsed.data.lastCodexFastOn === "boolean") {
            this.lastCodexFastOn = parsed.data.lastCodexFastOn;
            this.lastCodexFastOnByProvider.codex ??= parsed.data.lastCodexFastOn;
            changed = true;
          }
          if (parsed.data.lastCodexFastOnByProvider) {
            this.lastCodexFastOnByProvider = {
              ...this.lastCodexFastOnByProvider,
              ...parsed.data.lastCodexFastOnByProvider,
            };
            changed = true;
          }
          if (Array.isArray(parsed.data.protectedProviders)) {
            for (const p of parsed.data.protectedProviders) {
              this.knownProtectedProviders.add(p);
            }
          }
          if (Array.isArray(parsed.data.creditsProviders)) {
            for (const p of parsed.data.creditsProviders) {
              this.knownCreditsProviders.add(p);
            }
          }
          if (Array.isArray(parsed.data.revokedCreditsBurnProviders)) {
            for (const p of parsed.data.revokedCreditsBurnProviders) {
              this.revokedCreditsBurnProviders.add(p);
            }
          }
          if (parsed.data.lastKnownAccountKeyByProvider) {
            for (const [k, v] of Object.entries(parsed.data.lastKnownAccountKeyByProvider)) {
              if (typeof v === "string" && v.trim() && !this.lastKnownAccountKeyByProvider.has(k)) {
                this.lastKnownAccountKeyByProvider.set(k, v.trim());
              }
            }
          }
          if (parsed.data.directProbeBalances) {
            for (const [k, v] of Object.entries(parsed.data.directProbeBalances)) {
              if (!this.directProbeBalances.has(k)) {
                this.directProbeBalances.set(k, v);
              }
            }
          }
          if (changed) {
            this.notifyListeners("codex_fast", true);
          }
          this.stateLoaded = true;
          this.stateLoadFailed = false;
        } else {
          this.stateLoadFailed = true;
        }
      } catch (error) {
        if (
          error &&
          typeof error === "object" &&
          (error as NodeJS.ErrnoException).code === "ENOENT"
        ) {
          this.stateLoaded = true;
          this.stateLoadFailed = false;
        } else {
          this.stateLoadFailed = true;
        }
      }
    })();
    this.stateLoadPromise = run;
    try {
      await run;
    } finally {
      if (this.stateLoadPromise === run) this.stateLoadPromise = null;
    }
  }

  async getUsageSnapshotForCreateHook(
    paseo: Paseo | null,
    options?: AntigravityDemand & {
      requireFresh?: boolean;
      forceRefresh?: boolean;
      waitBudgetMs?: number;
      skipBackgroundRefresh?: boolean;
    },
  ): Promise<UsageSnapshot> {
    const pending = this.waitForAntigravity(paseo, options, options?.waitBudgetMs);
    const base = this.baseUsageSnapshotForCreateHook(paseo, options);
    if (!pending) return base;
    const [verified] = await Promise.all([pending, base]);
    const snapshot = this.peekUsageSnapshot(verified);
    return snapshot.isExpired ? { ...snapshot, reports: [], fetchedAtMs: 0 } : snapshot;
  }

  private async baseUsageSnapshotForCreateHook(
    paseo: Paseo | null,
    options?: {
      requireFresh?: boolean;
      forceRefresh?: boolean;
      waitBudgetMs?: number;
      skipBackgroundRefresh?: boolean;
    },
  ): Promise<UsageSnapshot> {
    if (paseo) this.rememberPaseo(paseo);
    const age = this.fetchedAtMs > 0 ? this.nowMs() - this.fetchedAtMs : Number.POSITIVE_INFINITY;
    if (!options?.forceRefresh && this.reports.length > 0 && age <= FRESH_TTL_MS) {
      return this.peekUsageSnapshot();
    }
    if (!options?.requireFresh && this.reports.length > 0 && age <= STALE_TTL_MS) {
      // Capture atomic snapshot BEFORE launching optional background refresh so reports,
      // fetchedAtMs, and revision always come from the exact same batch (P0 #3).
      const snap = this.peekUsageSnapshot();
      if (!options?.skipBackgroundRefresh) {
        void this.refreshUsage(paseo, { forceRefresh: false }).catch(() => {});
      }
      return snap;
    }

    // Compute fallback lazily at timeout/error time so `isFresh`/`isExpired` always reflect the
    // real post-wait clock, while retaining valid non-expired reports for non-burning siblings.
    const computeFallbackSnap = (): UsageSnapshot => {
      const curAge =
        this.fetchedAtMs > 0 ? this.nowMs() - this.fetchedAtMs : Number.POSITIVE_INFINITY;
      if (this.reports.length > 0 && curAge <= STALE_TTL_MS) {
        return this.peekUsageSnapshot();
      }
      return {
        reports: [],
        fetchedAtMs: 0,
        revision: this.reportsRevision,
        slotAccountIds: new Map(this.slotAccountIds),
        isFresh: false,
        isExpired: true,
      };
    };
    const waitBudgetMs = options?.waitBudgetMs ?? HOOK_WAIT_BUDGET_MS;
    const pending = this.refreshUsage(paseo, { forceRefresh: options?.forceRefresh === true })
      .then(() => this.peekUsageSnapshot())
      .catch(() => computeFallbackSnap());
    return Promise.race([
      pending,
      new Promise<UsageSnapshot>((resolve) =>
        setTimeout(() => resolve(computeFallbackSnap()), waitBudgetMs),
      ),
    ]);
  }

  async getUsageForCreateHook(paseo: Paseo | null): Promise<NormalizedUsageReport[]> {
    const snap = await this.getUsageSnapshotForCreateHook(paseo);
    return snap.reports;
  }

  async waitForCodexExtras(): Promise<void> {
    if (this.inFlightCodexExtras) {
      await this.inFlightCodexExtras;
    }
  }

  private overlayVerifiedCodexExtras(
    reports: NormalizedUsageReport[],
    slotAccountIds: ReadonlyMap<string, string>,
    excludedIds?: ReadonlySet<string>,
  ): boolean {
    if (this.codexExtrasCache.size === 0 || reports.length === 0) return false;
    const countBySource = new Map<string, number>();
    for (const r of reports) {
      countBySource.set(r.sourceId, (countBySource.get(r.sourceId) ?? 0) + 1);
    }
    let mutated = false;
    for (const report of reports) {
      if (excludedIds?.has(report.sourceId)) continue;
      if ((countBySource.get(report.sourceId) ?? 0) !== 1) continue;
      if (report.status !== "available" || report.billingHint === "metered") continue;
      const cached = this.codexExtrasCache.get(report.sourceId);
      if (!cached) continue;
      const expectedAcctId = slotAccountIds.get(report.sourceId)?.trim().toLowerCase() || null;
      const cachedAcctId = cached.accountId.trim().toLowerCase();
      // Strict two-sided account attribution: require non-empty matching accountId on BOTH sides.
      if (!expectedAcctId || !cachedAcctId || expectedAcctId !== cachedAcctId) continue;

      if (cached.resetCredits && report.resetCredits === undefined) {
        report.resetCredits = cached.resetCredits;
        mutated = true;
      }
      for (const extraWin of cached.additionalWindows) {
        if (isSparkQuotaWindow(extraWin)) continue;
        if (!report.windows.some((w) => w.id === extraWin.id)) {
          report.windows.push(extraWin);
          mutated = true;
        }
      }
    }
    return mutated;
  }

  private scheduleDetachedCodexExtrasRefresh(params: {
    metaList: readonly ProviderRuntimeMeta[];
    alreadyProbedSourceIds: ReadonlySet<string>;
    disabledFamilies: ReadonlySet<ProviderBaseFamily> | readonly ProviderBaseFamily[] | undefined;
    epoch: number;
    startInvalidationSeq: number;
  }): void {
    if (this.disposed) return;
    const runExtras = this.deps?.probeCodexExtras ?? probeCodexExtrasForSlots;
    const task = (async () => {
      const extrasList = await runExtras(params.metaList, params.alreadyProbedSourceIds, {
        disabledFamilies: params.disabledFamilies,
        inspectDefaultHome: this.shouldInspectDefaultHomes(),
        homeOverride: this.deps?.homeOverride,
      }).catch(() => [] as CodexExtrasProbeResult[]);
      if (
        this.disposed ||
        params.epoch < this.usageEpoch ||
        params.startInvalidationSeq !== this.invalidationSeq
      ) {
        return;
      }
      for (const extra of extrasList) {
        const extraAcctId = extra.accountId?.trim().toLowerCase() || null;
        const expectedSlotAcctId = this.slotAccountIds.get(extra.sourceId)?.trim().toLowerCase() || null;
        if (!extraAcctId || !expectedSlotAcctId || extraAcctId !== expectedSlotAcctId) {
          continue;
        }
        this.codexExtrasCache.set(extra.sourceId, {
          accountId: extraAcctId,
          resetCredits: extra.resetCredits,
          additionalWindows: extra.additionalWindows.filter((w) => !isSparkQuotaWindow(w)),
        });
      }
      if (this.reports.length === 0) return;
      const prevFingerprint = this.lastReportsFingerprint;
      const cloned = this.reports.map((r) => ({
        ...r,
        windows: r.windows.slice(),
      }));
      const mutated = this.overlayVerifiedCodexExtras(cloned, this.slotAccountIds);
      if (!mutated) return;
      const nextFingerprint = fingerprintUsageReports(cloned);
      this.reports = cloned;
      this.reportsRevision += 1;
      this.lastReportsFingerprint = nextFingerprint;
      if (prevFingerprint !== null && nextFingerprint !== prevFingerprint) {
        this.notifyListeners("usage", false);
      }
    })().finally(() => {
      if (this.inFlightCodexExtras === task) this.inFlightCodexExtras = null;
    });
    this.inFlightCodexExtras = task;
  }

  async refreshUsage(
    paseo: Paseo | null,
    options?: AntigravityDemand & { forceRefresh?: boolean },
  ): Promise<NormalizedUsageReport[]> {
    const [, verified] = await Promise.all([this.refreshBaseUsage(paseo, options), this.waitForAntigravity(paseo, options)]);
    return this.combinedUsage(verified).reports;
  }

  private async refreshBaseUsage(
    paseo: Paseo | null,
    options?: { forceRefresh?: boolean },
  ): Promise<NormalizedUsageReport[]> {
    if (paseo) this.rememberPaseo(paseo);
    const force = options?.forceRefresh === true;
    const age = this.fetchedAtMs > 0 ? this.nowMs() - this.fetchedAtMs : Number.POSITIVE_INFINITY;
    if (!force && this.reports.length > 0 && age <= FRESH_TTL_MS) {
      return this.reports;
    }
    if (
      this.inFlightUsage &&
      this.inFlightUsageInvalidationSeq === this.invalidationSeq &&
      (!force || this.inFlightUsageForce)
    ) {
      return this.inFlightUsage;
    }

    const probe = this.deps?.probeUsage ?? probeLiveUsageDirect;
    const probeExtended = this.deps?.probeExtendedProfiles ?? probeExtendedProfileUsages;
    const startInvalidationSeq = this.invalidationSeq;
    const epoch = ++this.usageEpoch;
    let run: Promise<NormalizedUsageReport[]> | null = null;
    const isStaleOrDisposed = (): boolean =>
      this.disposed || epoch < this.usageEpoch || startInvalidationSeq !== this.invalidationSeq;

    run = (async () => {
      // Ensure persisted state (including authoritative direct-probe balance records) is hydrated
      // before deciding which custom slots may skip direct probing (#5, #11).
      if (!this.stateLoaded) {
        await this.loadState();
      }
      if (isStaleOrDisposed()) {
        return this.inFlightUsage && this.inFlightUsage !== run
          ? this.inFlightUsage
          : this.reports;
      }

      const baseProbeStartedAtMs = this.nowMs();
      const baseProbeId = randomUUID();
      let baseProbeFailed = false;
      const [baseReports, metaList] = await Promise.all([
        probe(paseo ?? this.paseoRef, { forceRefresh: force }).catch(() => {
          baseProbeFailed = true;
          return [];
        }),
        this.getProviderMeta(force).catch(() => []),
      ]);
      const metaEpochAtFetch = this.providerMetaEpoch;
      const metadataReadFailed = this.providerMetaReadError;
      // Re-check epoch, invalidation, disposed, and live host disabledFamilies BEFORE spawning extended CLI probes (H2, #11).
      if (isStaleOrDisposed()) {
        return this.inFlightUsage && this.inFlightUsage !== run
          ? this.inFlightUsage
          : this.reports;
      }
      const liveDisabledFamilies = this.deps?.getDisabledFamilies?.();
      // The stock source is a manual, potentially stale, account-unbound snapshot.
      const cleanedBase = filterOutSelf(baseReports as AttributedUsageReport[])
        .filter(r => !this.antigravity || !isRouterAntigravity(r.sourceId));
      const ompUltraEntry = cleanedBase.find(
        (r) => r.sourceId === "omp" && r._entryId?.startsWith("omp:google-ai-ultra."),
      );
      if (ompUltraEntry?._entryId) {
        const nextOmpKey = hashAnonymousAccountId("omp", ompUltraEntry._entryId);
        if (this.ompUltraAccountKey && this.ompUltraAccountKey !== nextOmpKey) {
          this.latestEvidenceByKey.delete("omp/google-ai-ultra");
          this.notifyProviderForget("omp");
        }
        this.ompUltraAccountKey = nextOmpKey;
      }
      await this.deps?.cooldownStore?.observeOmpQuota(
        cleanedBase,
        this.nowMs(),
        false,
        this.deps?.getWeeklyCutoffPct?.(),
      );
      const identifiedBase = cleanedBase.filter(r => !isFailedClaudeLocator(r));
      const failedClaudeDiscovery = identifiedBase.length !== cleanedBase.length;
      const attributed = await attributeCliUsageReports(
        identifiedBase,
        metaList,
        this.deps?.homeOverride,
        this.shouldInspectDefaultHomes(),
      );
      if (isStaleOrDisposed()) {
        return this.inFlightUsage && this.inFlightUsage !== run
          ? this.inFlightUsage
          : this.reports;
      }

      const metaMap = buildProviderMetaMap(metaList);
      // On forced refresh (e.g. post-login), always probe isolated custom slots directly.
      // On normal refresh, also re-probe any Codex custom slot whose authoritative direct probe
      // previously saw exhausted/unknown or lower credits than the cached CLI report (#5).
      const availableBaseIds = force
        ? new Set<string>()
        : new Set(
            attributed.reports
              .filter((r) => {
                if (r.status !== "available") return false;
                if (isCodexFamily(r.sourceId, metaMap)) {
                  const authRecord = this.directProbeBalances.get(r.sourceId);
                  if (authRecord) {
                    const slotAcctId = attributed.slotAccountIds.get(r.sourceId) ?? null;
                    const sameAccount =
                      !authRecord.accountId ||
                      !slotAcctId ||
                      authRecord.accountId.toLowerCase() === slotAcctId.toLowerCase();
                    if (sameAccount) {
                      const cliCredits = getCodexCreditsRemaining(r);
                      if (
                        authRecord.creditsState === "unknown" ||
                        (authRecord.creditsState === "zero" && cliCredits !== null && cliCredits > 0)
                      ) {
                        return false;
                      }
                      if (
                        authRecord.creditsState === "positive" &&
                        authRecord.creditsRemaining !== null &&
                        cliCredits !== null &&
                        cliCredits > authRecord.creditsRemaining
                      ) {
                        return false;
                      }
                    }
                  }
                }
                return true;
              })
              .map((r) => r.sourceId),
          );

      const extProbeStartedAtMs = this.nowMs();
      const extProbeId = randomUUID();
      const extendedReports = await probeExtended(metaList, availableBaseIds, {
        disabledFamilies: liveDisabledFamilies,
        homeOverride: this.deps?.homeOverride,
      }).catch(() => []);
      if (isStaleOrDisposed()) {
        return this.inFlightUsage && this.inFlightUsage !== run
          ? this.inFlightUsage
          : this.reports;
      }

      // Without the profile map, a custom account can look like the only default
      // account. Do not publish that guess or overwrite the last verified identity.
      const metadataUnavailable = metadataReadFailed || this.providerMetaReadError;
      if (metadataUnavailable) {
        attributed.slotAccountIds.clear();
        attributed.mismatchedSlotIds.clear();
        attributed.detectedApiKeySlots.clear();
      }
      const mismatchedDirectProbeIds = new Set<string>();
      const directAvailableIds = new Set<string>();
      const directReports: AttributedUsageReport[] = [];
      for (const r of filterOutSelf(extendedReports)) {
        const probedAcctId = readProbedAccountId(r);
        const slotAcctId = attributed.slotAccountIds.get(r.sourceId) ?? null;
        // Never overwrite a direct probe's real accountId with the slot's local ID; reject on mismatch (#9).
        if (
          probedAcctId &&
          slotAcctId &&
          probedAcctId.toLowerCase() !== slotAcctId.toLowerCase()
        ) {
          mismatchedDirectProbeIds.add(r.sourceId);
          continue;
        }
        const effectiveAcctId = probedAcctId ?? slotAcctId;
        if (r.status === "available") {
          directAvailableIds.add(r.sourceId);
        }
        directReports.push({
          ...r,
          _fromDirectProbe: true,
          ...(effectiveAcctId ? { _accountId: effectiveAcctId } : {}),
        });
      }

      // A conflicting direct identity disqualifies every source for the slot, including
      // cached CLI data. Do not let a second report reintroduce the discarded identity.
      for (const id of mismatchedDirectProbeIds) attributed.slotAccountIds.delete(id);
      const trustedSlot = ({ sourceId }: AttributedUsageReport) => {
        if (mismatchedDirectProbeIds.has(sourceId)) return false;
        // An anonymous CLI or SDK fallback cannot inherit a known account's grant.
        // Keep its fingerprint so the next identified reading can prove a switch.
        if (this.lastKnownAccountKeyByProvider.has(sourceId) && !attributed.slotAccountIds.has(sourceId)) {
          return false;
        }
        return !metadataUnavailable || !(isCodexFamily(sourceId, metaMap) || isClaudeFamily(sourceId, metaMap));
      };
      const taggedExtended = directReports.filter(trustedSlot);
      const guardedBaseReports = attributed.reports.filter(trustedSlot).map((r) => {
        if (!isCodexFamily(r.sourceId, metaMap) || directAvailableIds.has(r.sourceId)) return r;
        const authRecord = this.directProbeBalances.get(r.sourceId);
        if (!authRecord || (authRecord.creditsState !== "zero" && authRecord.creditsState !== "unknown")) return r;
        const slotAcctId = attributed.slotAccountIds.get(r.sourceId);
        if (authRecord.accountId && slotAcctId && authRecord.accountId.toLowerCase() !== slotAcctId.toLowerCase()) {
          return r;
        }
        const unknown = authRecord.creditsState === "unknown";
        if (!unknown && getCodexCreditsState(r) !== "positive") return r;
        return {
          ...r,
          ...(unknown ? { hasUnknownCredits: true } : {}),
          balances: r.balances.map(b =>
            isCodexCreditsBalance(b) ? { ...b, remaining: unknown ? null : 0 } : b,
          ),
        };
      });

      const combined = dedupeUsageReports(
        filterOutSelf([...guardedBaseReports, ...taggedExtended]),
        { preferDirectProbe: force || directAvailableIds.size > 0 },
      );

      // Synchronously overlay previously verified, account-matched Codex extras (0 ms latency)
      // so `agent.create.before` is NEVER delayed by `codex app-server` extras probing.
      if (!metadataUnavailable && combined.length > 0) {
        this.overlayVerifiedCodexExtras(combined, attributed.slotAccountIds, mismatchedDirectProbeIds);
      }

      // Final check after all awaits before committing any cache or disk state (#11).
      if (isStaleOrDisposed()) {
        return this.inFlightUsage && this.inFlightUsage !== run
          ? this.inFlightUsage
          : this.reports;
      }

      const now = this.nowMs();
      let stateChanged = false;

      // Detect account switches, logouts, or explicit identity mismatches so old account reports,
      // direct-probe balances, and Fast history can NEVER authorize a newly switched account (#8, #14).
      const invalidatedSlotIds = new Set<string>([
        ...attributed.mismatchedSlotIds,
        ...mismatchedDirectProbeIds,
      ]);
      const trustedMetadata = !metadataUnavailable && this.providerMetaEpoch === metaEpochAtFetch;
      // An empty CLI result also represents timeouts. Only explicit loss of authentication
      // proves logout. Keep the persisted account hash for comparison after a missing read.
      for (const id of this.lastKnownAccountKeyByProvider.keys()) {
        const meta = metaMap.get(id);
        if (trustedMetadata && (meta?.authStatus === "unauthenticated" ||
          meta?.hasApiKeyEnv || meta?.billingMode === "metered" ||
          attributed.reports.some(r => r.sourceId === id && r.authStatus === "unauthenticated") ||
          directReports.some(r => r.sourceId === id && r.authStatus === "unauthenticated"))) {
          invalidatedSlotIds.add(id);
        }
      }
      const matchingAccounts = new Set<string>();
      for (const [slotId, nextAcctId] of attributed.slotAccountIds.entries()) {
        const prevAcctId = this.slotAccountIds.get(slotId) ?? null;
        if (prevAcctId && prevAcctId.toLowerCase() !== nextAcctId.toLowerCase()) {
          invalidatedSlotIds.add(slotId);
        }
        const nextAcctKey = hashAnonymousAccountId("acct", nextAcctId);
        const prevPersistedKey = this.lastKnownAccountKeyByProvider.get(slotId) ?? null;
        if (prevPersistedKey && prevPersistedKey !== nextAcctKey) {
          invalidatedSlotIds.add(slotId);
        }
        if (prevPersistedKey === nextAcctKey) matchingAccounts.add(slotId);
        if (prevPersistedKey !== nextAcctKey) {
          this.lastKnownAccountKeyByProvider.set(slotId, nextAcctKey);
          stateChanged = true;
        }
      }
      if (trustedMetadata) {
        for (const [id, extra] of attributed.claudeExtraUsage) {
          if (extra === "enabled" && !this.knownProtectedProviders.has(id)) {
            this.knownProtectedProviders.add(id);
            stateChanged = true;
          }
        }
      }
      const hasExposureHistory = (id: string) =>
        this.knownProtectedProviders.has(id) || this.knownCreditsProviders.has(id);
      const hasNoGrantOrExposure = (id: string) => {
        const meta = metaMap.get(id);
        return trustedMetadata && !this.stateLoadFailed && !invalidatedSlotIds.has(id) &&
          meta?.enabled !== false && meta?.authStatus !== "unauthenticated" &&
          meta?.billingMode !== "metered" && !meta?.hasApiKeyEnv &&
          !hasExposureHistory(id) &&
          !this.diskIdentityRevokedSlots.has(id) && this.deps?.canRecoverSubscription?.(id) === true;
      };
      const verifiedSubscriptionOnly = (id: string) =>
        attributed.claudeExtraUsage.get(id) === "disabled" && hasNoGrantOrExposure(id) &&
        !this.directProbeBalances.has(id) && !combined.some(r => r.sourceId === id && (
          r.status === "available" || r.authStatus === "unauthenticated" || r.billingHint === "metered" ||
          hasCodexCreditsExposure(r) || isFreePlanReport(r)
        ));
      if (failedClaudeDiscovery && trustedMetadata) {
        const slots = new Set(["claude", ...metaList.filter(m => m.baseFamily === "claude" &&
          m.isolatedHomePath && !m.hasApiKeyEnv && m.billingMode !== "metered").map(m => m.id)]);
        for (const id of slots) {
          if (combined.some(r => r.sourceId === id && r.status === "available")) continue;
          // Missing proof cannot release a lock. Only actual exposure or an existing
          // authorization justifies minting one on an unattributed discovery failure.
          if (this.deps?.canRecoverSubscription?.(id) === false || hasExposureHistory(id) ||
              this.directProbeBalances.has(id)) {
            invalidatedSlotIds.add(id);
          }
        }
      }
      for (const slotId of invalidatedSlotIds) {
        this.codexExtrasCache.delete(slotId);
        this.latestEvidenceByKey.delete(slotId);
        this.notifyProviderForget(slotId);
        this.bumpRevocationSeq(slotId);
        if (!this.revokedCreditsBurnProviders.has(slotId)) {
          this.revokedCreditsBurnProviders.add(slotId);
          stateChanged = true;
        }
        this.notifyCreditsAuthRevoked(slotId);
        if (this.directProbeBalances.delete(slotId)) stateChanged = true;
        if (Object.hasOwn(this.lastCodexFastOnByProvider, slotId)) {
          delete this.lastCodexFastOnByProvider[slotId];
          stateChanged = true;
        }
        if (slotId === "codex" && this.lastCodexFastOn !== undefined) {
          this.lastCodexFastOn = undefined;
          stateChanged = true;
        }
      }

      // Record authoritative direct-probe credits state for Codex slots (#5).
      for (const ext of taggedExtended) {
        if (ext.status !== "available" || !isCodexFamily(ext.sourceId, metaMap)) continue;
        const cState: CodexCreditsState = getCodexCreditsState(ext);
        const cRem = getCodexCreditsRemaining(ext);
        const acctId = ext._accountId ?? attributed.slotAccountIds.get(ext.sourceId) ?? null;
        const prevRec = this.directProbeBalances.get(ext.sourceId);
        if (
          !prevRec ||
          prevRec.creditsState !== cState ||
          prevRec.creditsRemaining !== cRem ||
          (prevRec.accountId ?? null) !== acctId
        ) {
          this.directProbeBalances.set(ext.sourceId, {
            creditsState: cState,
            creditsRemaining: cRem,
            observedAtMs: now,
            accountId: acctId,
          });
          stateChanged = true;
        }
      }

      if (this.providerMetaEpoch === metaEpochAtFetch) {
        for (const [slotId, hasCredentials] of attributed.detectedApiKeySlots) {
          this.refreshDetectedApiKeySlots.set(slotId, {
            hasCredentials,
            seq: ++this.apiKeyDetectionSeq,
          });
        }
      }
      for (const slotId of attributed.diskConfirmedSlots) {
        this.diskConfirmedAccountSlots.add(slotId);
        this.diskIdentityMissingSlots.delete(slotId);
        this.diskIdentityRevokedSlots.delete(slotId);
      }
      for (const slotId of this.diskIdentityMissingSlots) {
        // If disk identity is missing yet a CLI report still carries an accountId, treat it as a
        // stale CLI ghost identity and keep credits burn revoked until disk auth reappears.
        if (attributed.slotAccountIds.delete(slotId)) {
          this.diskIdentityRevokedSlots.add(slotId);
        }
      }
      this.slotAccountIds = attributed.slotAccountIds;
      const recovered: string[] = [];
      // A matching local subscription can remove an inherited false lock, never grant
      // quota or undo a revocation witnessed by this worker. Unattributed sibling reports
      // cannot establish continuity in a multi-account response.
      const localClaudeAccounts = new Set(Array.from(attributed.diskConfirmedSlots)
        .filter(id => isClaudeFamily(id, metaMap))
        .map(id => attributed.slotAccountIds.get(id)?.toLowerCase()));
      const conflictingClaudeReport = identifiedBase.some(r => r.sourceId === "claude" &&
        (!r._accountId || !localClaudeAccounts.has(r._accountId.toLowerCase())));
      for (const id of this.revokedCreditsBurnProviders) {
        if (conflictingClaudeReport || this.revocationSeqByProvider.has(id) ||
            !matchingAccounts.has(id) || !verifiedSubscriptionOnly(id)) continue;
        this.revokedCreditsBurnProviders.delete(id);
        recovered.push(id);
        stateChanged = true;
      }
      const prevFingerprint = this.lastReportsFingerprint;
      if (combined.length > 0) {
        const nextFingerprint = fingerprintUsageReports(combined);
        this.reports = combined;
        this.fetchedAtMs = now;
        this.reportsRevision += 1;
        this.lastReportsFingerprint = nextFingerprint;
        // Update persisted Codex Free/credits protection state so cold starts stay protected.
        const reportsById = new Map<string, NormalizedUsageReport[]>();
        for (const r of combined) {
          const list = reportsById.get(r.sourceId) ?? [];
          list.push(r);
          reportsById.set(r.sourceId, list);
        }
        for (const [sourceId, list] of reportsById) {
          const codex = isCodexFamily(sourceId, metaMap);
          if (!codex && !isClaudeFamily(sourceId, metaMap)) continue;
          const anyProtected = list.some((r) => isProtectedPaidCreditsReport(r));
          const allAvailableSafeSubscription =
            list.length === 1 &&
            list[0]!.status === "available" &&
            !anyProtected &&
            hasSubscriptionQuotaWindows(list[0]!);
          const report = list[0]!;
          const observedAt = directAvailableIds.has(sourceId)
            ? extProbeStartedAtMs : Date.parse(report.observedAt ?? "");
          const cleanReading = allAvailableSafeSubscription && report.authStatus === "authenticated" &&
            report.billingHint !== "metered" && !hasCodexCreditsExposure(report) &&
            isFreshCreditsObservationTime(observedAt, now) &&
            !taggedExtended.some(r => r.sourceId === sourceId && r.status !== "available");
          if (!codex) {
            // A direct quota sample cannot supersede Claude's extra-usage details
            // or refresh their timestamp. Both sources must be clean to lift protection.
            const base = guardedBaseReports.filter(r => r.sourceId === sourceId);
            const exposed = list.some(hasCodexCreditsExposure) || base.some(hasCodexCreditsExposure);
            if (exposed) {
              if (!this.knownProtectedProviders.has(sourceId)) {
                this.knownProtectedProviders.add(sourceId);
                stateChanged = true;
              }
            } else if (cleanReading && trustedMetadata && matchingAccounts.has(sourceId) &&
                       !invalidatedSlotIds.has(sourceId) && attributed.claudeExtraUsage.get(sourceId) === "disabled" &&
                       base.some(r => r.status === "available" && r._extraUsageDisabled && !r._refreshDeferred &&
                         isFreshCreditsObservationTime(Date.parse(r.observedAt ?? ""), now)) &&
                       this.knownProtectedProviders.delete(sourceId)) {
              stateChanged = true;
            }
          }
          if (cleanReading && this.revokedCreditsBurnProviders.has(sourceId) &&
              matchingAccounts.has(sourceId) && hasNoGrantOrExposure(sourceId)) {
            this.revokedCreditsBurnProviders.delete(sourceId);
            recovered.push(sourceId);
            stateChanged = true;
          }
          if (!codex) continue;
          if (anyProtected && !this.knownProtectedProviders.has(sourceId)) {
            this.knownProtectedProviders.add(sourceId);
            stateChanged = true;
          } else if (
            allAvailableSafeSubscription &&
            this.knownProtectedProviders.has(sourceId)
          ) {
            this.knownProtectedProviders.delete(sourceId);
            stateChanged = true;
          }

          const anyPaidCredits = list.some((r) => hasPaidSubscriptionCredits(r));
          // Only explicit confirmed zero credits (`balances: [{ unit: "credits", remaining: 0 }]`)
          // may clear `knownCreditsProviders`; omitted `balances` (`"absent"`) retains protection (#3).
          const singleConfirmedNoCredits =
            list.length === 1 &&
            list[0]!.status === "available" &&
            !list[0]!.hasUnknownCredits &&
            !anyProtected &&
            hasSubscriptionQuotaWindows(list[0]!) &&
            hasConfirmedZeroCredits(list[0]!);
          if (anyPaidCredits && !this.knownCreditsProviders.has(sourceId)) {
            this.knownCreditsProviders.add(sourceId);
            stateChanged = true;
          } else if (singleConfirmedNoCredits && this.knownCreditsProviders.has(sourceId)) {
            this.knownCreditsProviders.delete(sourceId);
            stateChanged = true;
          }
        }
        if (prevFingerprint === null) {
          this.notifyListeners("usage", true);
        } else if (nextFingerprint !== prevFingerprint) {
          this.notifyListeners("usage", false);
        }
      } else {
        // A missing reading cannot keep a previous account balance spendable.
        // Retain unrelated fallback reports only within their original stale TTL.
        const cacheExpired = this.fetchedAtMs <= 0 || now - this.fetchedAtMs > STALE_TTL_MS;
        const nextReports = cacheExpired ? [] : this.reports.filter(r =>
          !invalidatedSlotIds.has(r.sourceId) && !this.lastKnownAccountKeyByProvider.has(r.sourceId) &&
          !isCodexFamily(r.sourceId, metaMap) && !isClaudeFamily(r.sourceId, metaMap));
        if (nextReports.length !== this.reports.length) {
          this.reports = nextReports;
          this.reportsRevision += 1;
          if (nextReports.length === 0) {
            this.fetchedAtMs = 0;
          }
          const nextFingerprint = fingerprintUsageReports(nextReports);
          this.lastReportsFingerprint = nextFingerprint;
          if (prevFingerprint !== null && nextFingerprint !== prevFingerprint) {
            this.notifyListeners("usage", false);
          }
        }
      }

      for (const id of recovered) this.deps?.onSubscriptionRecovered?.(id);
      if (stateChanged) {
        if (invalidatedSlotIds.size > 0 || recovered.length > 0) {
          await this.persistState();
          if (isStaleOrDisposed()) return this.reports;
        } else {
          void this.persistState();
        }
      }
      // Build and emit pre-merge per-window evidence strictly AFTER cache state commits,
      // using `guardedBaseReports` (post authoritative direct-probe balance correction, H1)
      // and a shared monotonic `refreshSeq` per refresh cycle (H2).
      const refreshSeq = this.nextRefreshSeq();
      const preMergeEvidence = this.buildPreMergeEvidence({
        attributedReports: guardedBaseReports,
        directReports: taggedExtended,
        combinedReports: combined,
        slotAccountIds: attributed.slotAccountIds,
        metaMap,
        refreshSeq,
        baseProbeId,
        baseProbeStartedAtMs,
        extProbeId,
        extProbeStartedAtMs,
      });
      const latestByKey = new Map<string, ProviderObservationEvidence>();
      const conflictedKeys = new Set<string>();
      for (const sample of preMergeEvidence) {
        const key = this.evidenceKey(sample.provider, sample.ompGoogleUltra);
        if (sample.isConflicting) {
          conflictedKeys.add(key);
          latestByKey.delete(key);
          this.latestEvidenceByKey.delete(key);
          continue;
        }
        if (conflictedKeys.has(key) || sample.windows.length === 0) continue;
        const prev = latestByKey.get(key);
        if (!prev) {
          latestByKey.set(key, sample);
        } else {
          // Combine complementary non-conflicting windows (e.g. CLI weekly + direct 5h) taking
          // stricter usedPct on overlaps, conservative min observedAtMs, and never letting stale
          // positive credits mask zero/unknown credits (H1).
          const winMap = new Map<string, WindowSampleEvidence>();
          for (const w of prev.windows) winMap.set(w.windowId, w);
          for (const w of sample.windows) {
            const cur = winMap.get(w.windowId);
            if (!cur || w.usedPct > cur.usedPct) winMap.set(w.windowId, w);
          }
          // Direct balances supersede CLI balances in either direction. Keep the
          // amount and timestamp attached to the same observation as the state.
          const direct = sample.sourceKind === "direct_probe";
          const mergedReport = combined.find(r => r.sourceId === sample.provider);
          const useDirect = direct && sample.creditsState !== "absent";
          const mergedCreditsState = useDirect ? sample.creditsState
            : !direct && sample.creditsState && mergedReport ? getCodexCreditsState(mergedReport)
            : prev.creditsState;
          const protectedSlot = prev.isFreeOrProtected || sample.isFreeOrProtected;
          latestByKey.set(key, {
            ...prev,
            accountKey: prev.accountKey ?? sample.accountKey,
            observedAtMs: Math.min(prev.observedAtMs, sample.observedAtMs),
            probeStartedAtMs: Math.min(prev.probeStartedAtMs, sample.probeStartedAtMs),
            isMetered: prev.isMetered || sample.isMetered,
            isFreeOrProtected: protectedSlot,
            hasPaidCredits: mergedCreditsState === "positive" && !protectedSlot,
            creditsState: mergedCreditsState,
            creditsRemaining: mergedCreditsState === "positive" && mergedReport
              ? getCodexCreditsRemaining(mergedReport) ?? prev.creditsRemaining
              : mergedCreditsState === "zero" ? 0 : undefined,
            creditsObservedAtMs: useDirect ? sample.creditsObservedAtMs : prev.creditsObservedAtMs,
            windows: Array.from(winMap.values()),
          });
        }
      }
      // Evict stale non-Antigravity evidence keys that vanished or became invalid on this base refresh (H1).
      for (const [key, existingSample] of Array.from(this.latestEvidenceByKey.entries())) {
        if (existingSample.sourceKind === "antigravity") continue;
        if (!latestByKey.has(key)) {
          this.latestEvidenceByKey.delete(key);
        }
      }
      for (const [key, sample] of latestByKey) {
        this.latestEvidenceByKey.set(key, sample);
      }
      const refreshedBaseProviders = new Set<string>();
      for (const m of metaList) {
        if (!isRouterAntigravity(m.id)) refreshedBaseProviders.add(m.id);
      }
      for (const r of combined) {
        if (!isRouterAntigravity(r.sourceId)) refreshedBaseProviders.add(r.sourceId);
      }
      for (const sample of preMergeEvidence) {
        refreshedBaseProviders.add(sample.provider);
      }
      this.notifyObservations(preMergeEvidence, now);
      this.notifyRefreshCycle({
        source: "base",
        refreshSeq,
        nowMs: now,
        failed: baseProbeFailed && preMergeEvidence.length === 0,
        refreshedProviders: refreshedBaseProviders,
        samples: preMergeEvidence,
      });

      // Kick off Codex extras (`rateLimitResetCredits` & non-Spark specialty windows) strictly
      // detached in the background AFTER committing primary reports so create-hook latency is zero.
      const shouldProbeCodexExtras =
        Boolean(this.deps?.probeCodexExtras) || !this.deps?.probeUsage;
      if (shouldProbeCodexExtras && !metadataUnavailable && combined.length > 0 && !isStaleOrDisposed()) {
        const alreadyProbedExtras = new Set(
          taggedExtended
            .filter((r) => r.status === "available" && r.resetCredits !== undefined)
            .map((r) => r.sourceId),
        );
        this.scheduleDetachedCodexExtrasRefresh({
          metaList,
          alreadyProbedSourceIds: alreadyProbedExtras,
          disabledFamilies: liveDisabledFamilies,
          epoch,
          startInvalidationSeq,
        });
      }
      return this.reports;
    })().finally(() => {
      if (this.inFlightUsage === run) {
        this.inFlightUsage = null;
        this.inFlightUsageForce = false;
        this.inFlightUsageInvalidationSeq = -1;
      }
    });

    this.inFlightUsage = run;
    this.inFlightUsageForce = force;
    this.inFlightUsageInvalidationSeq = startInvalidationSeq;
    return run;
  }

  async getHostProviders(
    paseo: Paseo | null,
    options?: { forceRefresh?: boolean },
  ): Promise<HostProvidersState> {
    if (paseo && !this.persistentPaseo) this.paseoRef = paseo;
    const effectivePaseo = this.persistentPaseo ?? paseo ?? this.paseoRef;
    const force = options?.forceRefresh === true;
    const hasDegradedHostSnapshot =
      !this.hostProvidersCache ||
      this.hostProvidersCache.catalogSource !== "snapshot" ||
      this.hostProvidersCache.availableProviders.size === 0 ||
      this.hostProvidersCache.catalog.some(
        (c) => c.available && !c.disabled && c.models.length === 0,
      );
    const effectiveHostTtl = hasDegradedHostSnapshot ? 5_000 : HOST_PROVIDERS_TTL_MS;
    if (
      !force &&
      this.hostProvidersCache &&
      this.hostProvidersFetchedAtMs > 0 &&
      this.nowMs() - this.hostProvidersFetchedAtMs <= effectiveHostTtl
    ) {
      return this.hostProvidersCache;
    }
    if (
      this.inFlightHostProviders &&
      this.inFlightHostProvidersInvalidationSeq === this.invalidationSeq
    ) {
      return this.inFlightHostProviders;
    }
    const startInvalidationSeq = this.invalidationSeq;
    const epoch = ++this.hostProvidersEpoch;
    let run: Promise<HostProvidersState> | null = null;
    run = this.fetchHostProviders(
      effectivePaseo,
      epoch,
      startInvalidationSeq,
      () => run,
    ).finally(() => {
      if (this.inFlightHostProviders === run) {
        this.inFlightHostProviders = null;
        this.inFlightHostProvidersInvalidationSeq = -1;
      }
    });
    this.inFlightHostProviders = run;
    this.inFlightHostProvidersInvalidationSeq = startInvalidationSeq;
    return run;
  }

  private async fetchHostProviders(
    api: Paseo | null,
    epoch: number,
    startInvalidationSeq: number,
    getSelfPromise: () => Promise<HostProvidersState> | null,
  ): Promise<HostProvidersState> {
    const disabledProviders = await (
      this.deps?.readDisabledProviders ?? readLocalDisabledProviders
    )().catch(() => new Set<string>());
    const availableProviders = new Set<string>();
    const catalog: HostProviderCatalogEntry[] = [];

    const commitOrForward = (
      state: HostProvidersState,
    ): HostProvidersState | Promise<HostProvidersState> => {
      if (epoch < this.hostProvidersEpoch || startInvalidationSeq !== this.invalidationSeq) {
        const selfPromise = getSelfPromise();
        if (this.inFlightHostProviders && this.inFlightHostProviders !== selfPromise) {
          return this.inFlightHostProviders;
        }
        return this.hostProvidersCache ?? state;
      }
      const prevFingerprint = this.lastHostProvidersFingerprint;
      const nextFingerprint = fingerprintHostProviders(state);
      this.hostProvidersCache = state;
      this.hostProvidersFetchedAtMs = this.nowMs();
      this.lastHostProvidersFingerprint = nextFingerprint;
      if (prevFingerprint === null) {
        this.notifyListeners("host_providers", true);
      } else if (nextFingerprint !== prevFingerprint) {
        this.notifyListeners("host_providers", false);
      }
      return state;
    };

    if (!api?.providers) {
      return commitOrForward({
        availableProviders,
        disabledProviders,
        catalog,
        snapshotLoaded: false,
        catalogSource: "none",
      });
    }

    let snapshotLoaded = false;
    let catalogSource: HostProvidersState["catalogSource"] = "none";

    type SnapshotProviderEntry = {
      provider?: string;
      id?: string;
      label?: string;
      enabled?: boolean;
      available?: boolean;
      status?: string;
      models?: Array<{
        id: string;
        label?: string;
        thinkingOptions?: Array<{ id: string; label?: string }>;
        defaultThinkingOptionId?: string | null;
      }>;
      modes?: Array<{
        id: string;
        label?: string;
        permissionTier?: string;
        isUnattended?: boolean;
      }>;
      defaultModeId?: string | null;
      thinkingOptions?: Array<{ id: string; label?: string }>;
    };

    try {
      let snap = (await Promise.race([
        api.providers.snapshot(),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 4_000)),
      ])) as {
        entries?: SnapshotProviderEntry[];
        providers?: SnapshotProviderEntry[];
      } | null;

      let list = Array.isArray(snap?.entries)
        ? snap.entries
        : Array.isArray(snap?.providers)
          ? snap.providers
          : null;
      // On cold daemon start, `providers.snapshot()` can return `status: "loading"` entries with no
      // models yet. Wait briefly via `providers.waitForReady` so the first snapshot captures ready
      // providers and their full model lists instead of degrading to model-less `listAvailable`.
      const anyEnabledStillLoading =
        Array.isArray(list) &&
        list.some(
          (entry) =>
            entry.enabled !== false &&
            entry.status === "loading" &&
            (entry.provider ?? entry.id) !== SMART_ROUTER_PROVIDER_ID,
        );
      if (
        anyEnabledStillLoading &&
        typeof (api.providers as { waitForReady?: unknown }).waitForReady === "function"
      ) {
        const waited = (await Promise.race([
          (
            api.providers as {
              waitForReady: (opts?: { timeoutMs?: number }) => Promise<unknown>;
            }
          )
            .waitForReady({ timeoutMs: 3_500 })
            .catch(() => null),
          new Promise<null>((resolve) => setTimeout(() => resolve(null), 4_000)),
        ])) as {
          entries?: SnapshotProviderEntry[];
          providers?: SnapshotProviderEntry[];
        } | null;
        const waitedList = Array.isArray(waited?.entries)
          ? waited.entries
          : Array.isArray(waited?.providers)
            ? waited.providers
            : null;
        if (waitedList !== null) {
          snap = waited;
          list = waitedList;
        }
      }
      if (list !== null) {
        snapshotLoaded = true;
        catalogSource = "snapshot";
      }
      for (const entry of list ?? []) {
        const id = (entry.provider ?? entry.id ?? "").trim();
        if (!id || id === SMART_ROUTER_PROVIDER_ID) continue;
        const disabled = disabledProviders.has(id) || entry.enabled === false;
        if (disabled) disabledProviders.add(id);
        const available =
          !disabled &&
          (entry.available === true ||
            entry.status === "ready" ||
            entry.status === "available");
        if (available) availableProviders.add(id);

        const thinkingSeen = new Map<string, string>();
        for (const t of entry.thinkingOptions ?? []) {
          if (t?.id && !thinkingSeen.has(t.id)) {
            thinkingSeen.set(t.id, t.label?.trim() || t.id);
          }
        }
        for (const m of entry.models ?? []) {
          for (const t of m.thinkingOptions ?? []) {
            if (t?.id && !thinkingSeen.has(t.id)) {
              thinkingSeen.set(t.id, t.label?.trim() || t.id);
            }
          }
        }

        catalog.push({
          id,
          label: entry.label?.trim() || id,
          available,
          disabled,
          models: (entry.models ?? []).map((m) => ({
            id: m.id,
            label: m.label?.trim() || m.id,
            ...(Array.isArray(m.thinkingOptions)
              ? {
                  thinkingOptions: m.thinkingOptions.map((t) => ({
                    id: t.id,
                    label: t.label?.trim() || t.id,
                  })),
                }
              : {}),
            ...(m.defaultThinkingOptionId !== undefined
              ? { defaultThinkingOptionId: m.defaultThinkingOptionId }
              : {}),
          })),
          modes: (entry.modes ?? []).map((m) => ({
            id: m.id,
            label: m.label?.trim() || m.id,
            ...(typeof m.permissionTier === "string" ? { permissionTier: m.permissionTier } : {}),
            ...(typeof m.isUnattended === "boolean" ? { isUnattended: m.isUnattended } : {}),
          })),
          ...(typeof entry.defaultModeId === "string" && entry.defaultModeId.trim()
            ? { defaultModeId: entry.defaultModeId.trim() }
            : {}),
          thinkingOptions: Array.from(thinkingSeen.entries()).map(([tid, label]) => ({
            id: tid,
            label,
          })),
        });
      }

      // Paseo's `providers.snapshot()` populates models lazily on freshly booted daemons.
      // When `snapshot()` succeeded but an available provider's `models` array is empty, hydrate
      // its real model catalog via `providers.listModels` (bounded) so model-compatibility checks
      // work immediately after daemon start without guessing unknown capabilities.
      if (
        catalogSource === "snapshot" &&
        typeof (api.providers as { listModels?: unknown }).listModels === "function"
      ) {
        const listModelsFn = api.providers.listModels.bind(api.providers);
        const needModels = catalog.filter(
          (entry) => entry.available && !entry.disabled && entry.models.length === 0,
        );
        if (needModels.length > 0) {
          await Promise.all(
            needModels.map(async (entry) => {
              try {
                const res = (await Promise.race([
                  listModelsFn(entry.id as never),
                  new Promise<null>((resolve) => setTimeout(() => resolve(null), 5_000)),
                ])) as {
                  models?: Array<{
                    id: string;
                    label?: string;
                    thinkingOptions?: Array<{ id: string; label?: string }>;
                    defaultThinkingOptionId?: string | null;
                  }>;
                } | null;
                if (!res || !Array.isArray(res.models) || res.models.length === 0) return;
                entry.models = res.models.map((m) => ({
                  id: m.id,
                  label: m.label?.trim() || m.id,
                  ...(Array.isArray(m.thinkingOptions)
                    ? {
                        thinkingOptions: m.thinkingOptions.map((t) => ({
                          id: t.id,
                          label: t.label?.trim() || t.id,
                        })),
                      }
                    : {}),
                  ...(m.defaultThinkingOptionId !== undefined
                    ? { defaultThinkingOptionId: m.defaultThinkingOptionId }
                    : {}),
                }));
                if (entry.thinkingOptions.length === 0) {
                  const seen = new Map<string, string>();
                  for (const m of entry.models) {
                    for (const t of m.thinkingOptions ?? []) {
                      if (t?.id && !seen.has(t.id)) {
                        seen.set(t.id, t.label?.trim() || t.id);
                      }
                    }
                  }
                  entry.thinkingOptions = Array.from(seen.entries()).map(([tid, label]) => ({
                    id: tid,
                    label,
                  }));
                }
              } catch {
              }
            }),
          );
        }
      }
    } catch {
    }

    if (availableProviders.size === 0 && typeof api.providers.listAvailable === "function") {
      try {
        const res = (await Promise.race([
          api.providers.listAvailable(),
          new Promise<null>((resolve) => setTimeout(() => resolve(null), 3_000)),
        ])) as {
          providers?: Array<{
            provider?: string;
            id?: string;
            label?: string;
            available?: boolean;
            status?: string;
          }>;
        } | null;
        if (Array.isArray(res?.providers)) {
          snapshotLoaded = true;
          catalogSource = "list_available";
        }
        for (const entry of res?.providers ?? []) {
          const id = (entry.provider ?? entry.id ?? "").trim();
          if (!id || id === SMART_ROUTER_PROVIDER_ID) continue;
          const disabled = disabledProviders.has(id);
          const available =
            !disabled && (entry.available === true || entry.status === "available");
          if (available) availableProviders.add(id);
          if (!catalog.some((c) => c.id === id)) {
            catalog.push({
              id,
              label: entry.label?.trim() || id,
              available,
              disabled,
              models: [],
              modes: [],
              thinkingOptions: [],
            });
          }
        }
      } catch {
      }
    }

    return commitOrForward({
      availableProviders,
      disabledProviders,
      catalog,
      snapshotLoaded,
      catalogSource,
    });
  }
}
