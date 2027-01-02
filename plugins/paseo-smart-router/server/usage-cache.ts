import { recordStateHealth } from "./state-health";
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
  isPaidSubscriptionPlanReport,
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
  readClaudeHomeIdentity,
  readCodexHomeIdentity,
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
import type {
  ProviderAuthObservation,
  ProviderAuthProblemKind,
  ProviderHealthFamily,
} from "./provider-auth-health";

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
  providerInstances: z
    .array(
      z.object({
        id: z.string(),
        label: z.string().optional(),
      }),
    )
    .optional(),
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
  /** Opaque Paseo usage entry ID. Stripped before public output. */
  _entryId?: string | null;
  _fetchedAt?: string;
  _manual?: boolean;
  _extraUsageDisabled?: boolean;
  /** True when Paseo returned a cached report because a live refresh was deferred or failed. */
  _refreshDeferred?: boolean;
  /** Internal explicit account ID. Stripped before public output. */
  _accountId?: string | null;
  /** Structured upstream usage problem kind (e.g. rejected/expired/not_fetched). Stripped before public output. */
  _problemKind?: string | null;
  /** Upstream Paseo usage entry fetchedAt timestamp for real-fetch deduplication. Stripped before public output. */
  _authFetchedAt?: string | null;
  /** Paseo v0.23+ provider instance IDs owning this login report. Stripped before public output. */
  _providerInstanceIds?: string[];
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
    ...(report.creditsObservedAt !== undefined
      ? { creditsObservedAt: report.creditsObservedAt }
      : {}),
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
    if (!parsed.success) continue;
    const entry = parsed.data;
    if (entry.sourceId === "codex" && (!entry.id || !/^codex:[A-Za-z0-9._-]{1,128}$/.test(entry.id) ||
        entry.providerInstances?.some(p => !p.id || p.id !== p.id.trim()))) continue;
    parsedEntries.push(entry);
  }
  if (rawEntries.length > 0 && parsedEntries.length === 0) return null;
  return filterOutSelf(
    parsedEntries.map((entry) => {
      const status = normalizeStatus(entry.report?.status);
      const entryId = entry.id?.trim() || null;
      const problem = entry.report?.problem;
      const kind = problem && typeof problem === "object" && "kind" in problem ? problem.kind : null;
      const problemKind = typeof kind === "string" && kind.trim() ? kind.trim().toLowerCase() : null;
      const googleProblem = entry.sourceId === "omp" && entryId?.startsWith("omp:google-ai-ultra.") &&
        status === "unavailable" && (kind === "rejected" || kind === "expired") ? kind : null;
      const accountId = entry.sourceId === "claude" && entryId?.startsWith("claude:")
        ? entryId.slice("claude:".length).trim() : null;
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
      const explicitObservedAt =
        typeof entry.report?.observedAt === "string" && entry.report.observedAt.trim()
          ? entry.report.observedAt.trim()
          : null;
      // Preserve upstream sampling time. When Paseo defers a refresh on transient failure, it can
      // bump `fetchedAt` while keeping an older `successfulAt` / cached `report`: never promote
      // `fetchedAt` into a fresh `observedAt` for available quota when `refreshDeferred` is true.
      const observedAt =
        explicitObservedAt ||
        (typeof entry.successfulAt === "string" && entry.successfulAt.trim()) ||
        ((!refreshDeferred || status !== "available") && typeof entry.fetchedAt === "string" && entry.fetchedAt.trim()) ||
        null;
      const balances = normalizeBalances(entry.report?.balances);
      const providerInstanceIds = entry.providerInstances
        ?.map((p) => p.id.trim())
        .filter((id) => id.length > 0);
      // H1: A deferred/failed refresh must never re-authorize cached positive/unknown credits.
      const creditsBalanceDeferred =
        entry.sourceId === "codex" &&
        status === "available" &&
        refreshDeferred &&
        balances.some(
          (b) =>
            isCodexCreditsBalance(b) &&
            (b.remaining === null || (typeof b.remaining === "number" && b.remaining > 0)),
        );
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
        ...(creditsBalanceDeferred ? { creditsObservedAt: null } : {}),
        windows: normalizeWindows(entry.report?.windows),
        balances,
        ...(entryId ? { _entryId: entryId } : {}),
        ...(entry.sourceId === "codex" && entry.fetchedAt ? { _fetchedAt: entry.fetchedAt } : {}),
        ...(entry.refresh === "manual" ? { _manual: true } : {}),
        ...(refreshDeferred ? { _refreshDeferred: true } : {}),
        ...(accountId ? { _accountId: accountId } : {}),
        ...(problemKind ? { _problemKind: problemKind } : {}),
        ...(typeof entry.fetchedAt === "string" && entry.fetchedAt.trim() ? { _authFetchedAt: entry.fetchedAt.trim() } : {}),
        ...(providerInstanceIds && providerInstanceIds.length > 0
          ? { _providerInstanceIds: providerInstanceIds }
          : {}),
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
  /** True when at least one enabled host provider remained in `loading` after `waitForReady`. */
  hasLoadingProviders?: boolean;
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
): NormalizedUsageBalance[] {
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

async function readSlotDiskIdentities(params: {
  metaList: readonly ProviderRuntimeMeta[];
  families: readonly ("codex" | "claude")[];
  homeOverride?: string;
  inspectDefaultHomes: boolean;
  paseoHome: string;
  skipSlots?: ReadonlySet<string>;
}): Promise<{
  identityBySlotId: Map<string, LocalAccountIdentity | null>;
  customByFamily: Map<"codex" | "claude", Array<{ slot: ProviderRuntimeMeta; identity: LocalAccountIdentity | null }>>;
}> {
  const { metaList, families, homeOverride, inspectDefaultHomes, paseoHome, skipSlots } = params;
  const metaMap = buildProviderMetaMap(metaList);
  const identityBySlotId = new Map<string, LocalAccountIdentity | null>();
  const customByFamily = new Map<"codex" | "claude", Array<{ slot: ProviderRuntimeMeta; identity: LocalAccountIdentity | null }>>();
  const managedFor = (slot: ProviderRuntimeMeta | undefined, id: string) =>
    slot?.isolatedHomeOrigin === "managed" ? { paseoHome, providerId: id } : undefined;
  const readFamilyHome = (family: "codex" | "claude", dir: string, isDefault: boolean, allowSymlink: boolean, slot?: ProviderRuntimeMeta) =>
    family === "codex"
      ? readCodexHomeIdentity(dir, { allowSymlink, homeOverride, allowPaseoManagedDir: managedFor(slot, slot?.id ?? family) })
      : readClaudeHomeIdentity(dir, { isDefaultHome: isDefault, homeOverride, allowSymlink, allowPaseoManagedDir: managedFor(slot, slot?.id ?? family) });

  await Promise.all(
    families.map(async (family) => {
      const defaultMeta = metaMap.get(family);
      const defaultMetered = Boolean(defaultMeta?.hasApiKeyEnv || defaultMeta?.billingMode === "metered");
      const defaultBlocked = Boolean(skipSlots?.has(family) || defaultMeta?.usesExternalOAuthToken || defaultMeta?.invalidHomeConfig);
      const customSlots = metaList.filter(
        (m) =>
          m.baseFamily === family && m.id !== family && !skipSlots?.has(m.id) &&
          !m.hasApiKeyEnv && m.billingMode !== "metered" && !m.usesExternalOAuthToken &&
          !m.invalidHomeConfig && Boolean(m.isolatedHomePath),
      );
      const defaultPromise: Promise<LocalAccountIdentity | null> = defaultMetered
        ? Promise.resolve({ accountId: null, email: null, isApiKey: true, hasApiKeyCredentials: defaultMeta?.authStatus !== "unauthenticated" })
        : defaultBlocked || (!inspectDefaultHomes && !defaultMeta?.isolatedHomePath)
          ? Promise.resolve(null)
          : family === "codex"
            ? readFamilyHome("codex", resolveDefaultCodexHomePath({ configuredPath: defaultMeta?.isolatedHomePath, homeOverride }), false, !defaultMeta?.isolatedHomePath, defaultMeta)
            : (() => {
                const t = resolveDefaultClaudeConfigTarget({ configuredPath: defaultMeta?.isolatedHomePath, homeOverride });
                return readFamilyHome("claude", t.dir, t.isDefaultHome, !defaultMeta?.isolatedHomePath, defaultMeta);
              })();
      const [defaultId, customIds] = await Promise.all([
        defaultPromise.catch(() => null),
        Promise.all(customSlots.map(async (slot) => ({
          slot,
          identity: await readFamilyHome(family, slot.isolatedHomePath!, false, false, slot).catch(() => null),
        }))),
      ]);
      identityBySlotId.set(family, defaultId);
      for (const { slot, identity } of customIds) identityBySlotId.set(slot.id, identity);
      customByFamily.set(family, customIds);
    }),
  );
  return { identityBySlotId, customByFamily };
}

async function attributeCliUsageReports(
  reports: readonly AttributedUsageReport[],
  metaList: readonly ProviderRuntimeMeta[],
  homeOverride?: string,
  inspectDefaultHomes = true,
  paseoHome = resolvePaseoHome(),
): Promise<{
  reports: AttributedUsageReport[];
  identityBySlotId: Map<string, LocalAccountIdentity | null>;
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
  const families = ["codex", "claude"] as const;
  const output: AttributedUsageReport[] = reports.filter((r) => r.sourceId !== "codex" && r.sourceId !== "claude");
  const { identityBySlotId, customByFamily } = await readSlotDiskIdentities({
    metaList, families, homeOverride, inspectDefaultHomes, paseoHome,
  });

  for (const family of families) {
    const familyReports = reports.filter((r) => r.sourceId === family);
    const defaultMeta = metaMap.get(family);
    const defaultAlreadyMetered = Boolean(defaultMeta?.hasApiKeyEnv || defaultMeta?.billingMode === "metered");
    const defaultSkipDisk = Boolean(defaultMeta?.usesExternalOAuthToken || defaultMeta?.invalidHomeConfig);
    const defaultIdentity = identityBySlotId.get(family) ?? null;
    const customIdentities = customByFamily.get(family) ?? [];

    const codexOwners = new Map<string, string | null>();
    const recordIdentity = (id: string, identity: LocalAccountIdentity | null, alreadyMetered: boolean) => {
      if (identity?.isApiKey) {
        mismatchedSlotIds.add(id);
        if (!alreadyMetered) detectedApiKeySlots.set(id, identity.hasApiKeyCredentials !== false);
      } else if (identity?.accountId) {
        const owner = identity.codexSeat?.id ?? identity.accountId;
        slotAccountIds.set(id, owner);
        if (family === "codex" && metaMap.get(id)?.enabled !== false) {
          // 0.23.0 groups by workspace. A key shared by different seats is ambiguous
          // even if an individual provider instance still appears on the report.
          for (const key of [identity.accountId, identity.codexSeat?.usageKey]) {
            if (!key) continue;
            const reportId = `codex:${key}`;
            const prior = codexOwners.get(reportId);
            codexOwners.set(reportId, prior === undefined || prior === owner ? owner : null);
          }
        }
        diskConfirmedSlots.add(id);
        if (identity.claudeExtraUsage) claudeExtraUsage.set(id, identity.claudeExtraUsage);
      }
    };
    recordIdentity(family, defaultIdentity, defaultAlreadyMetered);
    for (const { slot, identity } of customIdentities) recordIdentity(slot.id, identity, false);
    if (familyReports.length === 0) continue;

    const legacyReports: AttributedUsageReport[] = [];
    for (const report of familyReports) {
      const codexEntry = family === "codex" ? report._entryId : null;
      const owner = codexEntry ? codexOwners.get(codexEntry) : report._accountId;
      let instances = report._providerInstanceIds;
      if (codexEntry && !instances?.length) {
        if (!owner) continue;
        instances = Array.from(slotAccountIds).filter(([, id]) => id === owner).map(([slot]) => slot);
      }
      if (!instances?.length) {
        legacyReports.push(report);
        continue;
      }
      // Paseo lists all tools sharing a card. Only a verified seat (or Claude
      // account) can vouch for that grouping. Never route the card to other tools.
      const verifiedGroup = owner && instances.some(id => {
        const identity = identityBySlotId.get(id);
        return family === "codex"
          ? identity?.codexSeat && codexEntry === `codex:${identity.codexSeat.usageKey}`
          : identity?.accountId === owner;
      });
      if (verifiedGroup) {
        instances = instances.filter(id => {
          const meta = metaMap.get(id);
          const pi = meta ? meta.baseFamily === "pi" : id === "pi";
          const openCode = (!meta || meta.baseFamily === "other") &&
            (id === "opencode" || meta?.extendsProvider === "opencode");
          return !pi && !(family === "codex" && openCode);
        });
        if (!instances.length) continue;
      }
      // A 0.23.0 workspace cache survives a seat switch. A deferred fetch reuses the
      // prior success, and a request started before the login can finish after it.
      if (codexEntry && instances.some(id => {
        const identity = identityBySlotId.get(id);
        if (!identity?.codexSeat || codexEntry !== `codex:${identity.accountId}`) return false;
        const since = identity.codexSeat.authChangedAt;
        return report._refreshDeferred || !(Date.parse(report._fetchedAt ?? "") > since &&
          Date.parse(report.observedAt ?? "") > since);
      })) continue;
      const reportAcctId = owner?.trim().toLowerCase() || null;
      // C1: Quarantine the entire shared report if ANY attached instance conflicts on disk or config.
      const conflictingIds = instances.filter((instId) => {
        const instMeta = metaMap.get(instId);
        const diskId = identityBySlotId.get(instId) ?? null;
        return (
          (instId !== family && instMeta?.baseFamily !== family) ||
          Boolean(instMeta && (instMeta.hasApiKeyEnv || instMeta.billingMode === "metered" || instMeta.usesExternalOAuthToken || instMeta.invalidHomeConfig || instMeta.authStatus === "unauthenticated")) ||
          diskId?.isApiKey === true ||
          (family === "codex"
            ? !owner || slotAccountIds.get(instId) !== owner
            : Boolean(reportAcctId && diskId?.accountId && diskId.accountId.trim().toLowerCase() !== reportAcctId))
        );
      });
      if (conflictingIds.length > 0) {
        for (const badId of conflictingIds) {
          if (badId === family || metaMap.get(badId)?.baseFamily === family) mismatchedSlotIds.add(badId);
        }
        continue;
      }
      for (const instId of instances) {
        const instMeta = metaMap.get(instId);
        if (instMeta?.enabled === false) continue;
        if (reportAcctId && !slotAccountIds.has(instId) && !instMeta?.usesExternalOAuthToken) {
          slotAccountIds.set(instId, reportAcctId);
        }
        output.push({ ...report, sourceId: instId, _accountId: owner });
      }
    }
    if (legacyReports.length === 0) continue;

    if (customIdentities.length === 0 && legacyReports.length === 1 && familyReports.length === 1) {
      const only = legacyReports[0]!;
      const explicitReportId = only._accountId?.trim().toLowerCase() || null;
      const explicitDefaultId = defaultIdentity && !defaultIdentity.isApiKey ? defaultIdentity.accountId?.trim().toLowerCase() || null : null;
      const unownedForeignMismatch =
        (Boolean(explicitReportId) && inspectDefaultHomes && !explicitDefaultId) ||
        (Boolean(defaultMeta?.baseUrlHost) && (!explicitDefaultId || (Boolean(explicitReportId) && explicitReportId !== explicitDefaultId)));
      if (
        defaultIdentity?.isApiKey || defaultSkipDisk || unownedForeignMismatch ||
        (explicitReportId && explicitDefaultId && explicitReportId !== explicitDefaultId) ||
        (defaultMeta?.authStatus === "unauthenticated" && !explicitReportId && !only.accountLabel)
      ) {
        if (!unownedForeignMismatch) mismatchedSlotIds.add(family);
        continue;
      }
      if (explicitReportId && !slotAccountIds.has(family)) slotAccountIds.set(family, explicitReportId);
      output.push(only);
      continue;
    }
    if (
      customIdentities.length === 0 && legacyReports.length > 1 &&
      !defaultIdentity?.accountId && !defaultIdentity?.email && !defaultIdentity?.isApiKey && !defaultSkipDisk &&
      !defaultMeta?.baseUrlHost && !(inspectDefaultHomes && legacyReports.every((r) => Boolean(r._accountId)))
    ) {
      output.push(...legacyReports);
      continue;
    }

    const candidateSlots = [
      ...(!defaultIdentity?.isApiKey && !defaultSkipDisk ? [{ id: family, identity: defaultIdentity }] : []),
      ...customIdentities.filter(({ identity }) => !identity?.isApiKey).map(({ slot, identity }) => ({ id: slot.id, identity })),
    ];
    for (const report of legacyReports) {
      const reportAcctId = report._accountId?.trim().toLowerCase() || null;
      const reportEmail = report.accountLabel?.trim().toLowerCase() || null;
      if (reportAcctId) {
        const idMatches = candidateSlots.filter((s) => s.identity?.accountId?.trim().toLowerCase() === reportAcctId);
        if (idMatches.length > 0) {
          for (const m of idMatches) output.push({ ...report, sourceId: m.id });
        } else if (reportEmail) {
          const emailOnly = candidateSlots.filter((s) => !s.identity?.accountId && s.identity?.email?.trim().toLowerCase() === reportEmail);
          if (emailOnly.length === 1) output.push({ ...report, sourceId: emailOnly[0]!.id });
        }
      } else if (reportEmail) {
        const emailMatches = candidateSlots.filter((s) => s.identity?.email?.trim().toLowerCase() === reportEmail);
        if (emailMatches.length === 1) output.push({ ...report, sourceId: emailMatches[0]!.id });
      } else if (customIdentities.length === 0 && legacyReports.length === 1 && !defaultIdentity?.isApiKey && !defaultSkipDisk && !defaultMeta?.baseUrlHost && defaultMeta?.authStatus !== "unauthenticated") {
        output.push(report);
      }
    }
  }

  return { reports: output, identityBySlotId, slotAccountIds, diskConfirmedSlots, mismatchedSlotIds, claudeExtraUsage, detectedApiKeySlots };
}

function dedupeUsageReports(reports: AttributedUsageReport[]): NormalizedUsageReport[] {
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
    const mergedBalances = mergeOrderIndependentBalances(list);
    const status: NormalizedUsageReport["status"] = available
      ? "available"
      : errored && mergedAuth !== "unauthenticated"
        ? "error"
        : base.status;
    const hasUnknownCredits = list.some((r) => r.hasUnknownCredits === true);
    const availableReports = list.filter((r) => r.status === "available");
    const oldestIso = (pick: (r: AttributedUsageReport) => string | null | undefined): string | null => {
      let best: string | null = null;
      let bestMs = Number.POSITIVE_INFINITY;
      for (const r of availableReports) {
        const val = pick(r);
        const ms = typeof val === "string" ? Date.parse(val) : Number.NaN;
        if (Number.isFinite(ms) && ms < bestMs) { bestMs = ms; best = val!; }
      }
      return best;
    };
    const mergedObservedAt = oldestIso((r) => r.observedAt);
    const mergedCreditsObservedAt: string | null | undefined = availableReports.some((r) => r.creditsObservedAt === null)
      ? null
      : (oldestIso((r) => r.creditsObservedAt) ?? undefined);

    const mergedResetCredits = list.find((r) => r.resetCredits !== undefined)?.resetCredits;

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
      ...(mergedCreditsObservedAt !== undefined
        ? { creditsObservedAt: mergedCreditsObservedAt }
        : {}),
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
      co: r.creditsObservedAt ?? null,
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

export interface PureSubscriptionLkgWindow {
  readonly id: string;
  readonly usedPct: number;
  readonly resetsAtMs: number | null;
  readonly durationSeconds?: number | null;
}

export interface PureSubscriptionLkgRecord {
  readonly provider: string;
  readonly family: "claude" | "codex";
  readonly accountKey: string;
  readonly observedAtMs: number;
  readonly windows: readonly PureSubscriptionLkgWindow[];
  readonly planLabel: string | null;
}

const DEFAULT_META_WAIT_TIMEOUT_MS = 2_500;
const LKG_FUTURE_SKEW_MS = 60_000;

function readWindowUsedPct(w: NormalizedUsageWindow | undefined): number | null {
  if (!w) return null;
  if (typeof w.usedPct === "number" && Number.isFinite(w.usedPct)) {
    return Math.max(0, Math.min(100, w.usedPct));
  }
  if (typeof w.remainingPct === "number" && Number.isFinite(w.remainingPct)) {
    return Math.max(0, Math.min(100, 100 - w.remainingPct));
  }
  return null;
}

function readWindowResetMs(w: NormalizedUsageWindow | undefined): number | null {
  if (!w?.resetsAt) return null;
  const ms = Date.parse(w.resetsAt);
  return Number.isFinite(ms) ? ms : null;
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
  /** Last-known-good config.json metadata isolated strictly for auth-health observation during transient read errors; never returned to routing admission. */
  private readonly lastKnownGoodConfigMeta = new Map<string, ProviderRuntimeMeta>();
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
  private inFlightDefaultHomeRefresh: Promise<void> | null = null;
  private readonly metaWaitTimeoutMs: number;
  private readonly lastKnownGoodPureSubByProvider = new Map<string, PureSubscriptionLkgRecord>();
  private readonly inProcessVerifiedZeroCreditsBySlot = new Map<string, { accountKey: string; observedAtMs: number }>();
  private readonly unverifiedCredentialsSlots = new Set<string>();
  private readonly diskClaudeExtraUsageBySlot = new Map<string, "enabled" | "disabled" | "unknown">();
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
      metaWaitTimeoutMs?: number;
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
      probeCodexExtras?: (
        metaList: readonly ProviderRuntimeMeta[],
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
    this.metaWaitTimeoutMs = Math.max(10, deps?.metaWaitTimeoutMs ?? DEFAULT_META_WAIT_TIMEOUT_MS);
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
      authObservations?: readonly ProviderAuthObservation[];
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
    authObservations?: readonly ProviderAuthObservation[];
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

  private clearPureSubGraceState(providerId?: string): void {
    if (providerId) {
      this.lastKnownGoodPureSubByProvider.delete(providerId);
      this.inProcessVerifiedZeroCreditsBySlot.delete(providerId);
      this.diskClaudeExtraUsageBySlot.delete(providerId);
      this.unverifiedCredentialsSlots.delete(providerId);
    } else {
      this.lastKnownGoodPureSubByProvider.clear();
      this.inProcessVerifiedZeroCreditsBySlot.clear();
      this.diskClaudeExtraUsageBySlot.clear();
      this.unverifiedCredentialsSlots.clear();
    }
  }

  async revokeCreditsAuthorization(providerId: string): Promise<void> {
    this.bumpRevocationSeq(providerId);
    this.clearPureSubGraceState(providerId);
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
    combinedReports: readonly NormalizedUsageReport[];
    slotAccountIds: ReadonlyMap<string, string>;
    metaMap: ReadonlyMap<string, ProviderRuntimeMeta>;
    refreshSeq: number;
    baseProbeId: string;
    baseProbeStartedAtMs: number;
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

    for (const [key, baseList] of groupedBase) {
      const combinedList = groupedCombined.get(key) ?? [];
      const conflicting = hasGroupConflict(baseList, combinedList);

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

        const windows = canonicalizeWindowEvidence({
          provider: r.sourceId,
          windows: r.windows,
          ompGoogleUltra: ultra,
          providerMeta: params.metaMap,
        });
        const creditsState = isCodexFamily(r.sourceId, params.metaMap) && !isMetered
          ? getCodexCreditsState(r)
          : undefined;
        const creditsRemaining =
          creditsState === "positive" ? getCodexCreditsRemaining(r) : creditsState === "zero" ? 0 : null;
        const creditsObservedAtMs =
          creditsState === undefined
            ? undefined
            : r.creditsObservedAt === null
              ? null
              : typeof r.creditsObservedAt === "string"
                ? Number.isFinite(Date.parse(r.creditsObservedAt))
                  ? Date.parse(r.creditsObservedAt)
                  : null
                : parsedObserved;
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
          ...(creditsObservedAtMs !== undefined ? { creditsObservedAtMs } : {}),
          ...(ultra ? { ompGoogleUltra: true } : {}),
          authStatus: r.authStatus ?? "unknown",
          planLabel: r.planLabel,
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
      this.hostProvidersCache.hasLoadingProviders === true ||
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
    options?: { includeReportRuntime?: boolean },
  ): ProviderRuntimeMeta[] {
    const includeReportRuntime = options?.includeReportRuntime !== false;
    const byId = new Map<string, ProviderRuntimeMeta>();
    const reportById = new Map<string, NormalizedUsageReport>();
    const reportCounts = new Map<string, number>();
    // Do not let invalidated/unfetched runtime reports or conflicting duplicates overwrite disk metadata.
    if (includeReportRuntime) {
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

  peekLastKnownGoodPureSub(providerId: string): PureSubscriptionLkgRecord | null {
    return this.lastKnownGoodPureSubByProvider.get(providerId) ?? null;
  }

  peekDiskClaudeExtraUsage(providerId: string): "enabled" | "disabled" | "unknown" {
    return this.diskClaudeExtraUsageBySlot.get(providerId) ?? "unknown";
  }

  /**
   * Returns an anonymous account key ONLY when backed by a live, non-revoked disk confirmation
   * (never falling back to persisted cross-restart history).
   */
  getDiskConfirmedAccountKey(providerId: string): string | null {
    if (
      !this.diskConfirmedAccountSlots.has(providerId) ||
      this.diskIdentityMissingSlots.has(providerId) ||
      this.diskIdentityRevokedSlots.has(providerId)
    ) {
      return null;
    }
    const rawId = this.slotAccountIds.get(providerId)?.trim();
    if (!rawId) return null;
    return hashAnonymousAccountId("acct", rawId);
  }

  hasDefaultHomeApiKey(family: "codex" | "claude"): boolean {
    return this.defaultHomeApiKeys.get(family)?.isApiKey === true;
  }

  hasUnverifiedCredentials(providerId: string, family: "codex" | "claude", hasIsolatedHome: boolean): boolean {
    if (this.unverifiedCredentialsSlots.has(providerId)) return true;
    if (!hasIsolatedHome && (providerId === "codex" || providerId === "claude")) {
      return this.defaultHomeApiKeys.get(family)?.unverified === true;
    }
    return false;
  }

  hasRefreshDetectedApiKey(providerId: string): boolean {
    return this.refreshDetectedApiKeySlots.has(providerId);
  }

  private async waitForPromiseBounded(
    promise: Promise<unknown>,
    deadlineMs: number,
  ): Promise<boolean> {
    const remainingMs = deadlineMs - Date.now();
    if (remainingMs <= 0) return false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let settled = false;
    try {
      await Promise.race([
        promise.then(
          () => {
            settled = true;
          },
          () => {
            settled = true;
          },
        ),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, remainingMs);
          timer.unref?.();
        }),
      ]);
      return settled;
    } finally {
      if (timer) clearTimeout(timer);
    }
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
    this.clearPureSubGraceState(providerId);
    if (providerId === "omp") {
      this.ompUltraAccountKey = null;
      this.latestEvidenceByKey.delete("omp/google-ai-ultra");
    }
    this.refreshDetectedApiKeySlots.delete(providerId);
    this.lastKnownGoodConfigMeta.delete(providerId);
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

  private async readFreshProviderMetaSnapshot(): Promise<HostProviderMetaResult> {
    const disabledFamilies = this.deps?.getDisabledFamilies?.();
    if (this.deps?.readProviderMetaResult) {
      return this.deps
        .readProviderMetaResult()
        .catch(() => ({ meta: [], readError: true }));
    }
    if (this.deps?.readProviderMeta) {
      try {
        return { meta: await this.deps.readProviderMeta(), readError: false };
      } catch {
        return { meta: [], readError: true };
      }
    }
    return readHostProviderMetaResult({
      disabledFamilies,
      homeOverride: this.deps?.homeOverride,
    }).catch(() => ({ meta: [], readError: true }));
  }

  /**
   * Fast local-file-only re-check of Paseo `config.json` instance settings + Codex/Claude
   * credential files (zero subprocesses). Immediately catches mid-TTL native `api_key` /
   * `oauth_token` / directory hot-switches (C2) and subscription account switches across default
   * and custom isolated homes, purging stale reports/evidence and revoking credits auth.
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

    if (!this.stateLoaded) {
      await this.loadState();
    }
    if (this.disposed || !this.stateLoaded || this.stateLoadFailed) return unverified;

    const deadlineMs = Date.now() + this.metaWaitTimeoutMs;
    const homeOverride = this.deps?.homeOverride;
    const paseoHome = resolvePaseoHome();
    const canRefreshMeta = Boolean(
      this.deps?.readProviderMetaResult || this.deps?.readProviderMeta || homeOverride || !this.deps?.probeUsage,
    );

    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (this.disposed || Date.now() >= deadlineMs) return unverified;

      // Re-verify lock exclusivity after every await so concurrent waiters cannot overwrite each other's lock (M1).
      let metaTimedOut = false;
      while (this.inFlightDefaultHomeRefresh || (canRefreshMeta && !metaTimedOut && this.inFlightProviderMeta)) {
        if (this.inFlightDefaultHomeRefresh) {
          const done = await this.waitForPromiseBounded(this.inFlightDefaultHomeRefresh, deadlineMs);
          if (!done || this.disposed) return unverified;
          continue;
        }
        if (canRefreshMeta && this.inFlightProviderMeta) {
          const done = await this.waitForPromiseBounded(this.inFlightProviderMeta, deadlineMs);
          if (this.disposed) return unverified;
          if (!done || this.inFlightProviderMeta !== null) {
            metaTimedOut = true;
            break;
          }
        }
      }
      if (this.disposed) return unverified;
      if (this.inFlightDefaultHomeRefresh) {
        const done = await this.waitForPromiseBounded(this.inFlightDefaultHomeRefresh, deadlineMs);
        if (!done || this.disposed || this.inFlightDefaultHomeRefresh) return unverified;
      }

      let releaseLock!: () => void;
      const diskLock = new Promise<void>((resolve) => {
        releaseLock = resolve;
      });
      this.inFlightDefaultHomeRefresh = diskLock;
      let shouldRetry = false;
      try {
        const startInvalidationSeq = this.invalidationSeq;
        const inspectSeq = ++this.defaultHomeInspectSeq;
        const prevMetaMap = buildProviderMetaMap(this.providerMetaCache ?? []);
        let nextMeta = this.providerMetaCache ?? [];
        if (canRefreshMeta && !metaTimedOut) {
          const freshMetaRes = await this.readFreshProviderMetaSnapshot();
          if (this.disposed || Date.now() > deadlineMs) return unverified;
          if (freshMetaRes.readError) {
            this.providerMetaCache = [];
            this.providerMetaReadError = true;
            return unverified;
          }
          if (startInvalidationSeq !== this.invalidationSeq || inspectSeq < this.defaultHomeInspectSeq) {
            shouldRetry = attempt === 0 && Date.now() < deadlineMs;
            if (shouldRetry) continue;
            return unverified;
          }
          nextMeta = freshMetaRes.meta;
          this.providerMetaEpoch += 1;
          this.providerMetaCache = nextMeta;
          this.lastKnownGoodConfigMeta.clear();
          for (const item of nextMeta) this.lastKnownGoodConfigMeta.set(item.id, item);
          this.providerMetaReadError = false;
          this.providerMetaFetchedAtMs = this.nowMs();
        }

        let stateChanged = false;
        let reportsPurged = false;
        const revokedSlots: string[] = [];
        const purgeSlot = (slotId: string) => {
          const prevLen = this.reports.length;
          this.reports = this.reports.filter((r) => r.sourceId !== slotId);
          if (this.reports.length !== prevLen) reportsPurged = true;
          this.latestEvidenceByKey.delete(slotId);
          this.clearPureSubGraceState(slotId);
          this.codexExtrasCache.delete(slotId);
          if (this.directProbeBalances.delete(slotId)) stateChanged = true;
          if (this.clearSlotFastState(slotId)) stateChanged = true;
        };

        const hotSwitchedBlockedSlots = new Set<string>();
        const transitioned = this.reconcileProviderMetaTransition(prevMetaMap, nextMeta, {
          purgeSlot,
          onRevoked: (id) => revokedSlots.push(id),
          hotSwitchedBlockedSlots,
        });
        if (transitioned.stateChanged) stateChanged = true;
        if (transitioned.anyInvalidated) this.usageEpoch += 1;

        const inspectDefaultHomes = this.shouldInspectDefaultHomes();
        const [codexInspection, claudeInspection, { identityBySlotId, customByFamily }] = await Promise.all([
          inspectDefaultHomes && !hotSwitchedBlockedSlots.has("codex")
            ? inspectDefaultHomeApiKey("codex", { homeOverride }).catch(() => ({ isApiKey: false, hasCredentials: false, unverified: true }))
            : Promise.resolve(null),
          inspectDefaultHomes && !hotSwitchedBlockedSlots.has("claude")
            ? inspectDefaultHomeApiKey("claude", { homeOverride }).catch(() => ({ isApiKey: false, hasCredentials: false, unverified: true }))
            : Promise.resolve(null),
          readSlotDiskIdentities({ metaList: nextMeta, families: ["codex", "claude"], homeOverride, inspectDefaultHomes, paseoHome, skipSlots: hotSwitchedBlockedSlots }),
        ]);
        if (this.disposed) return unverified;
        if (startInvalidationSeq !== this.invalidationSeq || inspectSeq < this.defaultHomeInspectSeq) {
          shouldRetry = attempt === 0 && Date.now() < deadlineMs;
          if (shouldRetry) continue;
          return unverified;
        }

        if (inspectDefaultHomes && codexInspection && claudeInspection) {
          for (const [family, inspection] of [["codex", codexInspection], ["claude", claudeInspection]] as const) {
            this.defaultHomeApiKeys.set(family, inspection);
            if (nextMeta.find((m) => m.id === family)?.isolatedHomePath) continue;
            if (inspection.isApiKey) { purgeSlot(family); this.clearSlotDiskState(family, true); }
            else {
              this.refreshDetectedApiKeySlots.delete(family);
              if (inspection.unverified) {
                this.unverifiedCredentialsSlots.add(family);
                this.lastKnownGoodPureSubByProvider.delete(family);
              } else {
                this.unverifiedCredentialsSlots.delete(family);
              }
            }
          }
        }

        const identityChecks: Array<{ slotId: string; family: "codex" | "claude"; identity: LocalAccountIdentity | null }> = [
          ...(customByFamily.get("codex") ?? []).map(({ slot, identity }) => ({ slotId: slot.id, family: "codex" as const, identity })),
          ...(customByFamily.get("claude") ?? []).map(({ slot, identity }) => ({ slotId: slot.id, family: "claude" as const, identity })),
          ...(["codex", "claude"] as const)
            .filter((f) => !hotSwitchedBlockedSlots.has(f) && (inspectDefaultHomes || Boolean(nextMeta.find((m) => m.id === f)?.isolatedHomePath)))
            .map((f) => ({ slotId: f, family: f, identity: identityBySlotId.get(f) ?? null })),
        ];

        const accountKeysByProvider: Record<string, string | null> = {};
        const revocationSeqByProvider: Record<string, number> = {};
        for (const blockedId of hotSwitchedBlockedSlots) {
          accountKeysByProvider[blockedId] = null;
          revocationSeqByProvider[blockedId] = this.revocationSeqByProvider.get(blockedId) ?? 0;
        }
        for (const id of creditsProvidersSet) {
          if (!(id in revocationSeqByProvider)) revocationSeqByProvider[id] = this.revocationSeqByProvider.get(id) ?? 0;
        }
        for (const { slotId, family, identity } of identityChecks) {
          if (identity?.unverified) {
            this.unverifiedCredentialsSlots.add(slotId);
            this.lastKnownGoodPureSubByProvider.delete(slotId);
          } else if (identity && !this.defaultHomeApiKeys.get(family)?.unverified) {
            this.unverifiedCredentialsSlots.delete(slotId);
          }
          if (family === "claude") {
            const extraState = identity?.claudeExtraUsage ?? "unknown";
            this.diskClaudeExtraUsageBySlot.set(slotId, extraState);
            if (extraState !== "disabled") {
              this.lastKnownGoodPureSubByProvider.delete(slotId);
            }
          }
          if (identity?.claudeExtraUsage === "enabled" && !this.knownProtectedProviders.has(slotId)) {
            this.knownProtectedProviders.add(slotId);
            this.clearPureSubGraceState(slotId);
            stateChanged = true;
          }
          if (identity?.isApiKey) {
            purgeSlot(slotId);
            this.clearSlotDiskState(slotId, true);
            accountKeysByProvider[slotId] = null;
          } else if (identity?.accountId) {
            if (this.adoptLegacyCodexSubscription(slotId, identity)) stateChanged = true;
            this.diskConfirmedAccountSlots.add(slotId);
            this.diskIdentityMissingSlots.delete(slotId);
            this.diskIdentityRevokedSlots.delete(slotId);
            const resolvedId = identity.codexSeat?.id ?? identity.accountId;
            const nextAcctKey = hashAnonymousAccountId("acct", resolvedId);
            const prevCachedId = this.slotAccountIds.get(slotId) ?? null;
            const switched =
              (prevCachedId !== null && hashAnonymousAccountId("acct", prevCachedId) !== nextAcctKey) ||
              (this.lastKnownAccountKeyByProvider.has(slotId) && this.lastKnownAccountKeyByProvider.get(slotId) !== nextAcctKey);
            this.slotAccountIds.set(slotId, resolvedId);
            accountKeysByProvider[slotId] = nextAcctKey;
            if (switched) {
              this.lastKnownAccountKeyByProvider.set(slotId, nextAcctKey);
              this.usageEpoch += 1;
              purgeSlot(slotId);
              this.bumpRevocationSeq(slotId);
              this.revokedCreditsBurnProviders.add(slotId);
              revokedSlots.push(slotId);
              stateChanged = true;
            }
          } else if (family === "codex" && (this.diskConfirmedAccountSlots.has(slotId) || creditsProvidersSet.has(slotId))) {
            const hadPrior = this.diskConfirmedAccountSlots.has(slotId) || this.lastKnownAccountKeyByProvider.has(slotId) || this.slotAccountIds.has(slotId);
            const hadCached = this.slotAccountIds.has(slotId) || this.latestEvidenceByKey.has(slotId) || this.reports.some((r) => r.sourceId === slotId);
            this.clearSlotDiskState(slotId, hadPrior);
            accountKeysByProvider[slotId] = null;
            if (hadCached) { purgeSlot(slotId); stateChanged = true; }
          } else {
            this.clearPureSubGraceState(slotId);
            accountKeysByProvider[slotId] = null;
          }
          revocationSeqByProvider[slotId] = this.revocationSeqByProvider.get(slotId) ?? 0;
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
        if (
          this.disposed ||
          startInvalidationSeq !== this.invalidationSeq ||
          inspectSeq < this.defaultHomeInspectSeq ||
          Date.now() > deadlineMs
        ) {
          return unverified;
        }
        return { verified: !metaTimedOut, accountKeysByProvider, revocationSeqByProvider };
      } finally {
        if (this.inFlightDefaultHomeRefresh === diskLock) {
          this.inFlightDefaultHomeRefresh = null;
        }
        releaseLock();
      }
    }
    return unverified;
  }

  async getProviderMeta(forceRefresh = false): Promise<ProviderRuntimeMeta[]> {
    const now = this.nowMs();
    if (
      !forceRefresh &&
      this.providerMetaCache !== null &&
      !this.providerMetaReadError &&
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

    // Capture any active disk inspection before registering inFlightProviderMeta, and assign
    // generation epochs only AFTER acquiring execution turn so newer force refreshes never get dropped (M1).
    const pendingDiskCheck = this.inFlightDefaultHomeRefresh;
    let run: Promise<ProviderRuntimeMeta[]> | null = null;
    run = (async () => {
      if (pendingDiskCheck) {
        await this.waitForPromiseBounded(pendingDiskCheck, Date.now() + this.metaWaitTimeoutMs).catch(() => {});
      }
      if (this.disposed) {
        return this.mergeProviderMetaWithRuntime(this.providerMetaCache ?? []);
      }
      const startInvalidationSeq = this.invalidationSeq;
      const startDetectSeq = this.apiKeyDetectionSeq;
      const inspectSeq = ++this.defaultHomeInspectSeq;
      const epoch = ++this.providerMetaEpoch;
      const shouldInspectDefaultHomes = this.shouldInspectDefaultHomes();
      const { meta: nextMeta, readError: nextReadError } = await this.readFreshProviderMetaSnapshot();
      const defaultHomeInspections = shouldInspectDefaultHomes
        ? await Promise.all([
            inspectDefaultHomeApiKey("codex", { homeOverride: this.deps?.homeOverride }).catch(
              () => ({ isApiKey: false, hasCredentials: false, unverified: true }),
            ),
            inspectDefaultHomeApiKey("claude", { homeOverride: this.deps?.homeOverride }).catch(
              () => ({ isApiKey: false, hasCredentials: false, unverified: true }),
            ),
          ])
        : null;

      // Guard against stale/error reads resolving after invalidation or a newer force refresh.
      if (this.disposed || epoch < this.providerMetaEpoch || startInvalidationSeq !== this.invalidationSeq) {
        if (!this.disposed && this.inFlightProviderMeta && this.inFlightProviderMeta !== run) {
          return this.inFlightProviderMeta;
        }
        return this.mergeProviderMetaWithRuntime(this.providerMetaCache ?? []);
      }

      if (defaultHomeInspections) {
        if (inspectSeq >= this.defaultHomeInspectSeq) {
          this.defaultHomeApiKeys.set("codex", defaultHomeInspections[0]);
          this.defaultHomeApiKeys.set("claude", defaultHomeInspections[1]);
          for (const [fam, insp] of [["codex", defaultHomeInspections[0]], ["claude", defaultHomeInspections[1]]] as const) {
            if (insp.isApiKey || insp.unverified) {
              this.clearPureSubGraceState(fam);
              if (insp.unverified) this.unverifiedCredentialsSlots.add(fam);
            }
          }
        }
      } else {
        this.defaultHomeApiKeys.clear();
      }
      for (const [slotId, entry] of this.refreshDetectedApiKeySlots.entries()) {
        if (entry.seq <= startDetectSeq) {
          this.refreshDetectedApiKeySlots.delete(slotId);
        }
      }

      if (nextReadError) {
        this.invalidateAntigravity();
      } else {
        const prevMetaMap = buildProviderMetaMap(this.providerMetaCache ?? []);
        for (const previous of prevMetaMap.values()) {
          if (isRouterAntigravity(previous.id)) {
            const next = nextMeta.find((s) => s.id === previous.id);
            if (!next || !eligibleAntigravity(next) || previous.isolatedHomePath !== next.isolatedHomePath) {
              this.invalidateAntigravity(previous.id);
            }
          }
        }
        let metaPurged = false;
        const transitioned = this.reconcileProviderMetaTransition(prevMetaMap, nextMeta, {
          purgeSlot: (id) => {
            const before = this.reports.length;
            this.reports = this.reports.filter((r) => r.sourceId !== id);
            if (this.reports.length !== before) metaPurged = true;
            this.revokeInvalidatedSlot(id, true);
          },
        });
        if (transitioned.anyInvalidated || metaPurged) {
          this.usageEpoch += 1;
          this.reportsRevision += 1;
          this.lastReportsFingerprint = fingerprintUsageReports(this.reports);
        }
        this.lastKnownGoodConfigMeta.clear();
        for (const item of nextMeta) this.lastKnownGoodConfigMeta.set(item.id, item);
      }
      // Always store authoritative read result (`[]` on readError) so routing admission stays fail-closed.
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
    this.inFlightProviderMetaInvalidationSeq = this.invalidationSeq;
    return run;
  }

  /**
   * Explicitly forgets persisted rebound/capability state for a single provider slot when an
   * account login, logout, switch, or deletion occurs (F7). Separated from cache invalidation
   * so startup/settings reloads never wipe unrelated subscriptions' persisted high-water marks.
   */
  forgetAccountState(providerId: string): void {
    this.latestEvidenceByKey.delete(providerId);
    this.clearPureSubGraceState(providerId);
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
      this.lastKnownGoodConfigMeta.delete(changedProviderId);
      this.slotAccountIds.delete(changedProviderId);
      this.latestEvidenceByKey.delete(changedProviderId);
      this.clearPureSubGraceState(changedProviderId);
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
      this.clearPureSubGraceState();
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
    this.clearPureSubGraceState();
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
          await recordStateHealth(this.statePath, "saved");
        } catch (error) {
          if (handle) await handle.close().catch(() => {});
          await rm(tmp, { force: true }).catch(() => {});
          throw error;
        }
      } catch (error) {
        await recordStateHealth(this.statePath, "write", error);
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
    if (this.disposed || this.stateLoadFailed) return;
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
          throw parsed.error;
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
          await recordStateHealth(this.statePath, "load", error);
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

  private withCodexCreditsBalance(
    balances: readonly NormalizedUsageBalance[],
    remaining: number | null,
  ): NormalizedUsageBalance[] {
    return balances.some(isCodexCreditsBalance)
      ? balances.map((b) => (isCodexCreditsBalance(b) ? { ...b, remaining } : b))
      : [...balances, { id: "credits", label: "Credits", remaining, unit: "credits" }];
  }

  private applyCodexCreditsVetoToReport<T extends NormalizedUsageReport>(
    report: T,
    slotAccountIds: ReadonlyMap<string, string>,
    requireDirectCreditsProof = false,
  ): T {
    const rec = this.directProbeBalances.get(report.sourceId);
    const slotAcctId = slotAccountIds.get(report.sourceId);
    const matchedRec =
      rec && rec.creditsState !== "absent" && (!rec.accountId || !slotAcctId || rec.accountId.toLowerCase() === slotAcctId.toLowerCase())
        ? rec
        : null;
    if (!matchedRec) {
      if (requireDirectCreditsProof && report.status === "available" && getCodexCreditsState(report) === "positive") {
        return { ...report, creditsObservedAt: null };
      }
      return report;
    }
    const observedIso = new Date(matchedRec.observedAtMs).toISOString();
    if (matchedRec.creditsState === "unknown") {
      return { ...report, hasUnknownCredits: true, creditsObservedAt: null, balances: this.withCodexCreditsBalance(report.balances, null) };
    }
    if (matchedRec.creditsState === "zero") {
      const reportState = getCodexCreditsState(report);
      const reportObsMs = report.observedAt ? Date.parse(report.observedAt) : Number.NaN;
      // Finding 2: An older direct zero reading can block spend authorization, but must never erase
      // a provably newer Paseo positive/unknown balance or strip balance-risk protection.
      if ((reportState === "positive" || reportState === "unknown") && Number.isFinite(reportObsMs) && reportObsMs > matchedRec.observedAtMs) {
        return { ...report, creditsObservedAt: null };
      }
      return {
        ...report,
        ...(report.hasUnknownCredits ? { hasUnknownCredits: false } : {}),
        creditsObservedAt: observedIso,
        balances: this.withCodexCreditsBalance(report.balances, 0),
      };
    }
    const recRem = matchedRec.creditsRemaining;
    if (recRem === null || !Number.isFinite(recRem) || recRem <= 0) return report;
    const reportRem = getCodexCreditsRemaining(report);
    const nextRem = reportRem !== null ? Math.min(reportRem, recRem) : recRem;
    // Always anchor `creditsObservedAt` to the direct probe's timestamp so Paseo's window-only
    // `mergeObservedReport` (`successfulAt` bumps) cannot extend stale positive balances.
    return {
      ...report,
      creditsObservedAt: report.creditsObservedAt === null ? null : observedIso,
      balances: this.withCodexCreditsBalance(report.balances, nextRem),
    };
  }

  private syncCodexPersistenceFlags(sourceId: string, list: readonly NormalizedUsageReport[]): boolean {
    let changed = false;
    const anyProtected = list.some((r) => isProtectedPaidCreditsReport(r));
    const singleSafeSub =
      list.length === 1 && list[0]!.status === "available" && !anyProtected && hasSubscriptionQuotaWindows(list[0]!);
    if (anyProtected && !this.knownProtectedProviders.has(sourceId)) {
      this.knownProtectedProviders.add(sourceId);
      changed = true;
    } else if (singleSafeSub && this.knownProtectedProviders.delete(sourceId)) {
      changed = true;
    }
    const anyPaid = list.some((r) => hasPaidSubscriptionCredits(r));
    const singleZero = singleSafeSub && !list[0]!.hasUnknownCredits && hasConfirmedZeroCredits(list[0]!);
    if (anyPaid && !this.knownCreditsProviders.has(sourceId)) {
      this.knownCreditsProviders.add(sourceId);
      changed = true;
    } else if (singleZero && this.knownCreditsProviders.delete(sourceId)) {
      changed = true;
    }
    return changed;
  }

  private clearSlotDiskState(slotId: string, revoke: boolean): void {
    this.slotAccountIds.delete(slotId);
    this.diskConfirmedAccountSlots.delete(slotId);
    this.diskIdentityMissingSlots.add(slotId);
    this.clearPureSubGraceState(slotId);
    if (revoke) this.diskIdentityRevokedSlots.add(slotId);
  }

  private reconcileProviderMetaTransition(
    prevMetaMap: ReadonlyMap<string, ProviderRuntimeMeta>,
    nextMeta: readonly ProviderRuntimeMeta[],
    hooks: {
      purgeSlot: (slotId: string) => void;
      onRevoked?: (slotId: string) => void;
      hotSwitchedBlockedSlots?: Set<string>;
    },
  ): { stateChanged: boolean; anyInvalidated: boolean } {
    let stateChanged = false;
    let anyInvalidated = false;
    const nextIds = new Set(nextMeta.map((m) => m.id));
    for (const prevId of prevMetaMap.keys()) {
      if (nextIds.has(prevId)) continue;
      anyInvalidated = true;
      hooks.purgeSlot(prevId);
      this.clearSlotDiskState(prevId, true);
      this.bumpRevocationSeq(prevId);
      if (!this.revokedCreditsBurnProviders.has(prevId)) { this.revokedCreditsBurnProviders.add(prevId); stateChanged = true; }
      hooks.onRevoked?.(prevId);
    }
    for (const next of nextMeta) {
      const prev = prevMetaMap.get(next.id);
      const changed = Boolean(prev && (
        prev.billingMode !== next.billingMode || prev.hasApiKeyEnv !== next.hasApiKeyEnv ||
        Boolean(prev.usesExternalOAuthToken) !== Boolean(next.usesExternalOAuthToken) ||
        Boolean(prev.invalidHomeConfig) !== Boolean(next.invalidHomeConfig) ||
        prev.isolatedHomePath !== next.isolatedHomePath || prev.baseUrlHost !== next.baseUrlHost
      ));
      const blocked = Boolean(next.hasApiKeyEnv || next.billingMode === "metered" || next.usesExternalOAuthToken || next.invalidHomeConfig);
      if (!changed && !blocked) continue;
      if (changed) anyInvalidated = true;
      if (changed || this.reports.some((r) => r.sourceId === next.id) || this.latestEvidenceByKey.has(next.id) || this.slotAccountIds.has(next.id) || this.directProbeBalances.has(next.id)) {
        hooks.purgeSlot(next.id);
      }
      if (!blocked) continue;
      hooks.hotSwitchedBlockedSlots?.add(next.id);
      const hadPrior = this.slotAccountIds.has(next.id) || this.diskConfirmedAccountSlots.has(next.id) || this.lastKnownAccountKeyByProvider.has(next.id);
      this.clearSlotDiskState(next.id, changed || hadPrior);
      if (changed || hadPrior) {
        this.bumpRevocationSeq(next.id);
        if (!this.revokedCreditsBurnProviders.has(next.id)) { this.revokedCreditsBurnProviders.add(next.id); stateChanged = true; }
        if (changed) hooks.onRevoked?.(next.id);
      }
    }
    return { stateChanged, anyInvalidated };
  }

  private clearSlotFastState(slotId: string): boolean {
    let changed = false;
    if (Object.hasOwn(this.lastCodexFastOnByProvider, slotId)) {
      delete this.lastCodexFastOnByProvider[slotId];
      changed = true;
    }
    if (slotId === "codex" && this.lastCodexFastOn !== undefined) {
      this.lastCodexFastOn = undefined;
      changed = true;
    }
    return changed;
  }

  // A pre-seat installation persisted only the workspace hash. Upgrade that
  // fingerprint once on cold start, never a grant, balance or prior revocation.
  private adoptLegacyCodexSubscription(id: string, identity: LocalAccountIdentity | null | undefined): boolean {
    if (!identity?.codexSeat || !identity.accountId || this.slotAccountIds.has(id) ||
        this.lastKnownAccountKeyByProvider.get(id) !== hashAnonymousAccountId("acct", identity.accountId) ||
        this.stateLoadFailed || this.diskIdentityRevokedSlots.has(id) || this.revokedCreditsBurnProviders.has(id) ||
        this.knownCreditsProviders.has(id) || this.knownProtectedProviders.has(id) ||
        this.deps?.canRecoverSubscription?.(id) !== true) return false;
    const prior = this.directProbeBalances.get(id);
    if (prior && prior.creditsState !== "zero" && prior.creditsState !== "absent") return false;
    this.directProbeBalances.delete(id);
    this.clearSlotFastState(id);
    this.lastKnownAccountKeyByProvider.set(id, hashAnonymousAccountId("acct", identity.codexSeat.id));
    return true;
  }

  private revokeInvalidatedSlot(slotId: string, clearFast = true): boolean {
    let changed = false;
    this.codexExtrasCache.delete(slotId);
    this.latestEvidenceByKey.delete(slotId);
    this.clearPureSubGraceState(slotId);
    this.notifyProviderForget(slotId);
    this.bumpRevocationSeq(slotId);
    if (!this.revokedCreditsBurnProviders.has(slotId)) {
      this.revokedCreditsBurnProviders.add(slotId);
      changed = true;
    }
    this.notifyCreditsAuthRevoked(slotId);
    if (this.directProbeBalances.delete(slotId)) changed = true;
    if (clearFast && this.clearSlotFastState(slotId)) changed = true;
    return changed;
  }

  private ingestCodexExtrasBatch(
    extrasList: readonly CodexExtrasProbeResult[],
    slotAccountIds: ReadonlyMap<string, string>,
    now: number,
  ): { stateChanged: boolean; mismatchedIds: Set<string>; creditsUpdatedIds: Set<string> } {
    let stateChanged = false;
    const mismatchedIds = new Set<string>();
    const creditsUpdatedIds = new Set<string>();
    for (const extra of extrasList) {
      const extraAcctId = extra.accountId?.trim().toLowerCase() || null;
      const expectedSlotAcctId = slotAccountIds.get(extra.sourceId)?.trim().toLowerCase() || null;
      if (extra.identityChanged || extra.isApiKey === true || (extraAcctId && expectedSlotAcctId && extraAcctId !== expectedSlotAcctId)) {
        mismatchedIds.add(extra.sourceId);
        continue;
      }
      if (extra.status === "error" || extra.status === "unavailable" || !extraAcctId || extraAcctId !== expectedSlotAcctId) {
        continue;
      }
      this.codexExtrasCache.set(extra.sourceId, {
        accountId: extraAcctId,
        resetCredits: extra.resetCredits,
        additionalWindows: extra.additionalWindows.filter((w) => !isSparkQuotaWindow(w)),
      });
      if (extra.creditsState !== undefined && extra.creditsState !== "absent") {
        const parsedObs = extra.observedAt ? Date.parse(extra.observedAt) : Number.NaN;
        const observedAtMs = Number.isFinite(parsedObs) ? parsedObs : now;
        const cRem = extra.creditsState === "positive" ? (extra.creditsRemaining ?? null) : extra.creditsState === "zero" ? 0 : null;
        const prev = this.directProbeBalances.get(extra.sourceId);
        if (!prev || prev.creditsState !== extra.creditsState || prev.creditsRemaining !== cRem || prev.observedAtMs !== observedAtMs || (prev.accountId ?? null) !== extraAcctId) {
          this.directProbeBalances.set(extra.sourceId, { creditsState: extra.creditsState, creditsRemaining: cRem, observedAtMs, accountId: extraAcctId });
          stateChanged = true;
        }
        if (extra.creditsState === "zero" && extraAcctId && expectedSlotAcctId === extraAcctId && !this.disposed) {
          this.inProcessVerifiedZeroCreditsBySlot.set(extra.sourceId, {
            accountKey: hashAnonymousAccountId("acct", slotAccountIds.get(extra.sourceId)!),
            observedAtMs,
          });
        } else if (extra.creditsState === "positive" || extra.creditsState === "unknown") {
          this.inProcessVerifiedZeroCreditsBySlot.delete(extra.sourceId);
          this.lastKnownGoodPureSubByProvider.delete(extra.sourceId);
        }
        // Finding 4: Latch balance-risk protection immediately on verified direct identity even
        // during Paseo's 60s post-login discovery gap or shared-report quarantine.
        if (extra.creditsState === "unknown" && !this.knownProtectedProviders.has(extra.sourceId)) {
          this.knownProtectedProviders.add(extra.sourceId);
          stateChanged = true;
        } else if (extra.creditsState === "positive" && !this.knownCreditsProviders.has(extra.sourceId)) {
          this.knownCreditsProviders.add(extra.sourceId);
          stateChanged = true;
        }
        creditsUpdatedIds.add(extra.sourceId);
      }
    }
    return { stateChanged, mismatchedIds, creditsUpdatedIds };
  }

  private scheduleDetachedCodexExtrasRefresh(params: {
    metaList: readonly ProviderRuntimeMeta[];
    disabledFamilies: ReadonlySet<ProviderBaseFamily> | readonly ProviderBaseFamily[] | undefined;
    epoch: number;
    startInvalidationSeq: number;
  }): void {
    if (this.disposed) return;
    const runExtras = this.deps?.probeCodexExtras ?? probeCodexExtrasForSlots;
    const task = (async () => {
      const extrasList = await runExtras(params.metaList, {
        disabledFamilies: params.disabledFamilies,
        inspectDefaultHome: this.shouldInspectDefaultHomes(),
        homeOverride: this.deps?.homeOverride,
      }).catch(() => [] as CodexExtrasProbeResult[]);
      if (this.disposed || params.epoch < this.usageEpoch || params.startInvalidationSeq !== this.invalidationSeq) return;
      const ingested = this.ingestCodexExtrasBatch(extrasList, this.slotAccountIds, this.nowMs());
      let stateChanged = ingested.stateChanged;
      for (const badId of ingested.mismatchedIds) {
        this.slotAccountIds.delete(badId);
        if (this.revokeInvalidatedSlot(badId, false)) stateChanged = true;
      }
      if (this.reports.length === 0) {
        if (stateChanged) void this.persistState();
        return;
      }
      const prevFingerprint = this.lastReportsFingerprint;
      const metaMap = buildProviderMetaMap(params.metaList);
      const cloned = this.reports
        .filter((r) => !ingested.mismatchedIds.has(r.sourceId))
        .map((r) => {
          const copy = { ...r, windows: r.windows.slice() };
          return isCodexFamily(r.sourceId, metaMap) ? this.applyCodexCreditsVetoToReport(copy, this.slotAccountIds, true) : copy;
        });
      this.overlayVerifiedCodexExtras(cloned, this.slotAccountIds, ingested.mismatchedIds);
      for (const report of cloned) {
        if (!ingested.creditsUpdatedIds.has(report.sourceId)) continue;
        if (this.syncCodexPersistenceFlags(report.sourceId, [report])) stateChanged = true;
        const ev = this.latestEvidenceByKey.get(report.sourceId);
        if (ev) {
          const cState = getCodexCreditsState(report);
          const cObsMs =
            report.creditsObservedAt === null
              ? null
              : typeof report.creditsObservedAt === "string" && Number.isFinite(Date.parse(report.creditsObservedAt))
                ? Date.parse(report.creditsObservedAt)
                : ev.creditsObservedAtMs;
          this.latestEvidenceByKey.set(report.sourceId, {
            ...ev,
            isFreeOrProtected: ev.isFreeOrProtected || isProtectedPaidCreditsReport(report) || this.knownProtectedProviders.has(report.sourceId),
            hasPaidCredits: hasPaidSubscriptionCredits(report),
            creditsState: cState,
            creditsRemaining: cState === "positive" ? getCodexCreditsRemaining(report) : cState === "zero" ? 0 : null,
            creditsObservedAtMs: cObsMs,
          });
        }
      }
      const nextFingerprint = fingerprintUsageReports(cloned);
      if (cloned.length !== this.reports.length || (prevFingerprint !== null && nextFingerprint !== prevFingerprint)) {
        this.reports = cloned;
        this.reportsRevision += 1;
        this.lastReportsFingerprint = nextFingerprint;
        this.notifyListeners("usage", false);
      }
      if (stateChanged) void this.persistState();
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
    const runExtras = this.deps?.probeCodexExtras ?? probeCodexExtrasForSlots;
    const shouldProbeCodexExtras =
      Boolean(this.deps?.probeCodexExtras) || !this.deps?.probeUsage;
    const startInvalidationSeq = this.invalidationSeq;
    const epoch = ++this.usageEpoch;
    let run: Promise<NormalizedUsageReport[]> | null = null;
    const isStaleOrDisposed = (): boolean =>
      this.disposed || epoch < this.usageEpoch || startInvalidationSeq !== this.invalidationSeq;

    run = (async () => {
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
      const effectivePaseo = this.persistentPaseo ?? paseo ?? this.paseoRef;
      const needsHostWarmup =
        Boolean(effectivePaseo?.providers) &&
        (this.hostProvidersCache === null ||
          !this.hostProvidersCache.snapshotLoaded ||
          this.isHostProvidersStale());
      await Promise.all([
        this.getProviderMeta(force).catch(() => []),
        needsHostWarmup
          ? this.getHostProviders(effectivePaseo, {
              forceRefresh: !this.hostProvidersCache?.snapshotLoaded || force,
            }).catch(() => null)
          : Promise.resolve(null),
      ]);
      // Use disk/config/host baseline metadata (without previous cycle's cached runtime reports)
      // so a prior cycle's auth rejection never self-quarantines subsequent auth failures or recovery.
      const metaList = this.mergeProviderMetaWithRuntime(this.providerMetaCache ?? [], {
        includeReportRuntime: false,
      });
      const metaEpochAtFetch = this.providerMetaEpoch;
      const metadataReadFailed = this.providerMetaReadError;
      if (isStaleOrDisposed()) {
        return this.inFlightUsage && this.inFlightUsage !== run
          ? this.inFlightUsage
          : this.reports;
      }
      const liveDisabledFamilies = this.deps?.getDisabledFamilies?.();
      const runInlineCodexExtras = force && shouldProbeCodexExtras && !metadataReadFailed;
      const [baseReports, inlineExtras] = await Promise.all([
        probe(paseo ?? this.paseoRef, { forceRefresh: force }).catch(() => {
          baseProbeFailed = true;
          return [];
        }),
        runInlineCodexExtras
          ? runExtras(metaList, {
              disabledFamilies: liveDisabledFamilies,
              inspectDefaultHome: this.shouldInspectDefaultHomes(),
              homeOverride: this.deps?.homeOverride,
            }).catch(() => [] as CodexExtrasProbeResult[])
          : Promise.resolve(null as CodexExtrasProbeResult[] | null),
      ]);
      if (isStaleOrDisposed()) {
        return this.inFlightUsage && this.inFlightUsage !== run
          ? this.inFlightUsage
          : this.reports;
      }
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
      const attributionMetaList =
        metadataReadFailed && this.lastKnownGoodConfigMeta.size > 0
          ? this.mergeProviderMetaWithRuntime(Array.from(this.lastKnownGoodConfigMeta.values()), {
              includeReportRuntime: false,
            })
          : metaList;
      const attributed = await attributeCliUsageReports(
        identifiedBase,
        attributionMetaList,
        this.deps?.homeOverride,
        this.shouldInspectDefaultHomes(),
      );
      if (isStaleOrDisposed()) {
        return this.inFlightUsage && this.inFlightUsage !== run
          ? this.inFlightUsage
          : this.reports;
      }

      const metaMap = buildProviderMetaMap(metaList);
      const attributionMetaMap =
        attributionMetaList === metaList ? metaMap : buildProviderMetaMap(attributionMetaList);
      const metadataUnavailable = metadataReadFailed || this.providerMetaReadError;
      if (metadataUnavailable) {
        attributed.slotAccountIds.clear();
        attributed.mismatchedSlotIds.clear();
        attributed.detectedApiKeySlots.clear();
      }

      const now = this.nowMs();
      let stateChanged = false;
      for (const id of attributed.slotAccountIds.keys()) {
        if (this.slotAccountIds.has(id) || attributed.mismatchedSlotIds.has(id) ||
            attributed.reports.some(r => r.sourceId === id && hasCodexCreditsExposure(r)) ||
            inlineExtras?.some(r => r.sourceId === id && (r.creditsState === "positive" || r.creditsState === "unknown"))) continue;
        if (this.adoptLegacyCodexSubscription(id, attributed.identityBySlotId.get(id))) stateChanged = true;
      }
      const mismatchedExtrasIds = new Set<string>();
      const confirmedPositiveCreditsIds = new Set<string>();
      if (inlineExtras && !metadataUnavailable) {
        const ingested = this.ingestCodexExtrasBatch(inlineExtras, attributed.slotAccountIds, now);
        if (ingested.stateChanged) stateChanged = true;
        for (const id of ingested.mismatchedIds) {
          mismatchedExtrasIds.add(id);
          attributed.slotAccountIds.delete(id);
        }
        for (const id of ingested.creditsUpdatedIds) {
          if (this.directProbeBalances.get(id)?.creditsState === "positive") {
            confirmedPositiveCreditsIds.add(id);
          }
        }
      }

      const trustedSlot = ({ sourceId }: AttributedUsageReport) => {
        if (mismatchedExtrasIds.has(sourceId)) return false;
        // An anonymous CLI or SDK fallback cannot inherit a known account's grant.
        // Keep its fingerprint so the next identified reading can prove a switch.
        if (this.lastKnownAccountKeyByProvider.has(sourceId) && !attributed.slotAccountIds.has(sourceId)) {
          return false;
        }
        return (
          !metadataUnavailable ||
          !(
            isCodexFamily(sourceId, metaMap) ||
            isClaudeFamily(sourceId, metaMap) ||
            isCodexFamily(sourceId, attributionMetaMap) ||
            isClaudeFamily(sourceId, attributionMetaMap)
          )
        );
      };
      const guardedBaseReports = attributed.reports.filter(trustedSlot).map((r) => {
        if (!isCodexFamily(r.sourceId, metaMap)) return r;
        const vetoed = this.applyCodexCreditsVetoToReport(r, attributed.slotAccountIds, shouldProbeCodexExtras);
        // On forced refresh with direct Codex probing enabled, a failed/missing live credits check
        // must never let Paseo's `successfulAt` re-authorize old positive credits.
        if (
          runInlineCodexExtras &&
          vetoed.status === "available" &&
          getCodexCreditsState(vetoed) === "positive" &&
          !confirmedPositiveCreditsIds.has(vetoed.sourceId)
        ) {
          return { ...vetoed, creditsObservedAt: null };
        }
        return vetoed;
      });

      const combined = dedupeUsageReports(filterOutSelf(guardedBaseReports));

      if (!metadataUnavailable && combined.length > 0) {
        this.overlayVerifiedCodexExtras(combined, attributed.slotAccountIds, mismatchedExtrasIds);
      }

      if (isStaleOrDisposed()) {
        return this.inFlightUsage && this.inFlightUsage !== run
          ? this.inFlightUsage
          : this.reports;
      }

      const invalidatedSlotIds = new Set<string>([
        ...attributed.mismatchedSlotIds,
        ...mismatchedExtrasIds,
      ]);
      const trustedMetadata = !metadataUnavailable && this.providerMetaEpoch === metaEpochAtFetch;
      for (const id of this.lastKnownAccountKeyByProvider.keys()) {
        const meta = metaMap.get(id);
        if (trustedMetadata && (meta?.authStatus === "unauthenticated" ||
          meta?.hasApiKeyEnv || meta?.billingMode === "metered" ||
          meta?.usesExternalOAuthToken || meta?.invalidHomeConfig ||
          attributed.reports.some(r => r.sourceId === id && r.authStatus === "unauthenticated"))) {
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
        for (const [id, identity] of attributed.identityBySlotId) {
          if (isClaudeFamily(id, metaMap)) {
            const extraState = identity?.claudeExtraUsage ?? "unknown";
            this.diskClaudeExtraUsageBySlot.set(id, extraState);
            if (extraState !== "disabled") {
              this.lastKnownGoodPureSubByProvider.delete(id);
            }
          }
        }
        for (const [id, extra] of attributed.claudeExtraUsage) {
          if (extra === "enabled" && !this.knownProtectedProviders.has(id)) {
            this.knownProtectedProviders.add(id);
            this.lastKnownGoodPureSubByProvider.delete(id);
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
          !meta?.usesExternalOAuthToken && !meta?.invalidHomeConfig &&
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
          m.isolatedHomePath && !m.hasApiKeyEnv && m.billingMode !== "metered" &&
          !m.usesExternalOAuthToken && !m.invalidHomeConfig).map(m => m.id)]);
        for (const id of slots) {
          if (combined.some(r => r.sourceId === id && r.status === "available")) continue;
          if (this.deps?.canRecoverSubscription?.(id) === false || hasExposureHistory(id) ||
              this.directProbeBalances.has(id)) {
            invalidatedSlotIds.add(id);
          }
        }
      }
      for (const slotId of invalidatedSlotIds) {
        if (this.revokeInvalidatedSlot(slotId, true)) stateChanged = true;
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
        if (attributed.slotAccountIds.delete(slotId)) {
          this.diskIdentityRevokedSlots.add(slotId);
        }
      }
      this.slotAccountIds = attributed.slotAccountIds;
      const recovered: string[] = [];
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
          const observedAt = Date.parse(report.observedAt ?? "");
          const cleanReading = allAvailableSafeSubscription && report.authStatus === "authenticated" &&
            report.billingHint !== "metered" && !hasCodexCreditsExposure(report) &&
            isFreshCreditsObservationTime(observedAt, now);
          if (!codex) {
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
          if (codex && this.syncCodexPersistenceFlags(sourceId, list)) stateChanged = true;

          // Maintain in-memory pure-subscription LKG strictly for positively proved Claude/Codex
          // subscriptions using in-process zero-credits/extra-usage evidence and full per-pool windows (H2/H3/H4).
          const baseReportsForSlot = guardedBaseReports.filter((r) => r.sourceId === sourceId);
          const nonSparkWindows = report.windows.filter((w) => !isSparkQuotaWindow(w));
          const lkgWindows: PureSubscriptionLkgWindow[] = [];
          for (const w of nonSparkWindows) {
            const usedPct = readWindowUsedPct(w);
            if (usedPct === null) continue;
            lkgWindows.push({
              id: w.id,
              usedPct,
              resetsAtMs: readWindowResetMs(w),
              ...(typeof w.durationSeconds === "number" ? { durationSeconds: w.durationSeconds } : {}),
            });
          }
          const slotMeta = metaMap.get(sourceId);
          const diskIdentity = attributed.identityBySlotId.get(sourceId);
          if (diskIdentity?.unverified) {
            this.unverifiedCredentialsSlots.add(sourceId);
          }
          const directBal = this.directProbeBalances.get(sourceId);
          const directBalBlocksPureSub = Boolean(
            directBal && directBal.creditsState !== "zero" && directBal.creditsState !== "absent",
          );
          const slotHardBlocked =
            list.length !== 1 ||
            invalidatedSlotIds.has(sourceId) ||
            this.knownProtectedProviders.has(sourceId) ||
            this.knownCreditsProviders.has(sourceId) ||
            this.revokedCreditsBurnProviders.has(sourceId) ||
            directBalBlocksPureSub ||
            this.refreshDetectedApiKeySlots.has(sourceId) ||
            this.hasUnverifiedCredentials(sourceId, codex ? "codex" : "claude", Boolean(slotMeta?.isolatedHomePath)) ||
            ((sourceId === "codex" || sourceId === "claude") &&
              !slotMeta?.isolatedHomePath &&
              this.defaultHomeApiKeys.get(sourceId)?.isApiKey === true) ||
            report.authStatus === "unauthenticated" ||
            report.billingHint === "metered" ||
            isFreePlanReport(report) ||
            anyProtected ||
            hasCodexCreditsExposure(report) ||
            baseReportsForSlot.some(hasCodexCreditsExposure) ||
            slotMeta?.enabled === false ||
            slotMeta?.authStatus === "unauthenticated" ||
            slotMeta?.billingMode === "metered" ||
            Boolean(slotMeta?.hasApiKeyEnv || slotMeta?.usesExternalOAuthToken || slotMeta?.invalidHomeConfig) ||
            (!codex && attributed.claudeExtraUsage.get(sourceId) === "enabled");
          if (slotHardBlocked) {
            this.clearPureSubGraceState(sourceId);
          } else if (
            cleanReading &&
            trustedMetadata &&
            !this.stateLoadFailed &&
            Number.isFinite(observedAt) &&
            observedAt <= now + LKG_FUTURE_SKEW_MS &&
            lkgWindows.length > 0 &&
            attributed.diskConfirmedSlots.has(sourceId)
          ) {
            const rawDiskId = attributed.slotAccountIds.get(sourceId)?.trim();
            const acctKey = rawDiskId ? hashAnonymousAccountId("acct", rawDiskId) : null;
            let effectiveObservedAtMs: number | null = null;
            if (acctKey) {
              if (codex) {
                // H2: Require live in-process zero-credits proof (never persisted cross-restart zero).
                const liveZeroBase = baseReportsForSlot.find((r) => {
                  if (r.status !== "available" || r._refreshDeferred || !hasConfirmedZeroCredits(r)) return false;
                  const cObs = Date.parse(r.creditsObservedAt ?? r.observedAt ?? "");
                  return Number.isFinite(cObs) && cObs <= now + LKG_FUTURE_SKEW_MS && isFreshCreditsObservationTime(cObs, now);
                });
                const liveZeroBaseMs = liveZeroBase
                  ? Date.parse(liveZeroBase.creditsObservedAt ?? liveZeroBase.observedAt ?? "")
                  : Number.NaN;
                const liveZeroDirect = this.inProcessVerifiedZeroCreditsBySlot.get(sourceId);
                const directZeroFresh = Boolean(
                  liveZeroDirect &&
                  liveZeroDirect.accountKey === acctKey &&
                  liveZeroDirect.observedAtMs <= now + LKG_FUTURE_SKEW_MS &&
                  isFreshCreditsObservationTime(liveZeroDirect.observedAtMs, now),
                );
                const creditsProofMs = Number.isFinite(liveZeroBaseMs)
                  ? liveZeroBaseMs
                  : directZeroFresh
                    ? liveZeroDirect!.observedAtMs
                    : Number.NaN;
                if (
                  isPaidSubscriptionPlanReport(report) &&
                  hasConfirmedZeroCredits(report) &&
                  baseReportsForSlot.every((r) => !r._refreshDeferred) &&
                  Number.isFinite(creditsProofMs)
                ) {
                  this.inProcessVerifiedZeroCreditsBySlot.set(sourceId, {
                    accountKey: acctKey,
                    observedAtMs: creditsProofMs,
                  });
                  effectiveObservedAtMs = Math.min(observedAt, creditsProofMs);
                }
              } else {
                const liveExtraOff = baseReportsForSlot.find(
                  (r) =>
                    r.status === "available" &&
                    r._extraUsageDisabled === true &&
                    !r._refreshDeferred &&
                    isFreshCreditsObservationTime(Date.parse(r.observedAt ?? ""), now),
                );
                if (attributed.claudeExtraUsage.get(sourceId) === "disabled" && liveExtraOff) {
                  const extraObs = Date.parse(liveExtraOff.observedAt ?? "");
                  effectiveObservedAtMs = Number.isFinite(extraObs) ? Math.min(observedAt, extraObs) : observedAt;
                }
              }
            }
            if (acctKey && effectiveObservedAtMs !== null) {
              this.lastKnownGoodPureSubByProvider.set(sourceId, {
                provider: sourceId,
                family: codex ? "codex" : "claude",
                accountKey: acctKey,
                observedAtMs: effectiveObservedAtMs,
                windows: lkgWindows,
                planLabel: report.planLabel ?? null,
              });
            }
          }
        }
        if (prevFingerprint === null) {
          this.notifyListeners("usage", true);
        } else if (nextFingerprint !== prevFingerprint) {
          this.notifyListeners("usage", false);
        }
      } else {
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

      const refreshSeq = this.nextRefreshSeq();
      const preMergeEvidence = this.buildPreMergeEvidence({
        attributedReports: guardedBaseReports,
        combinedReports: combined,
        slotAccountIds: attributed.slotAccountIds,
        metaMap,
        refreshSeq,
        baseProbeId,
        baseProbeStartedAtMs,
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
          const winMap = new Map<string, WindowSampleEvidence>();
          for (const w of prev.windows) winMap.set(w.windowId, w);
          for (const w of sample.windows) {
            const cur = winMap.get(w.windowId);
            if (!cur || w.usedPct > cur.usedPct) winMap.set(w.windowId, w);
          }
          const mergedReport = combined.find(r => r.sourceId === sample.provider);
          const mergedCreditsState =
            sample.creditsState && mergedReport ? getCodexCreditsState(mergedReport) : prev.creditsState;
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
            creditsObservedAtMs:
              prev.creditsObservedAtMs === null || sample.creditsObservedAtMs === null
                ? null
                : prev.creditsObservedAtMs !== undefined && sample.creditsObservedAtMs !== undefined
                  ? Math.min(prev.creditsObservedAtMs, sample.creditsObservedAtMs)
                  : prev.creditsObservedAtMs ?? sample.creditsObservedAtMs,
            windows: Array.from(winMap.values()),
          });
        }
      }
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
      const authObservations: ProviderAuthObservation[] = [];
      const observedAtIso = new Date(now).toISOString();
      const mapHealthFamily = (report: AttributedUsageReport, baseFam: ProviderBaseFamily): ProviderHealthFamily => {
        if (isCodexFamily(report.sourceId, metaMap) || baseFam === "codex") return "openai";
        if (isClaudeFamily(report.sourceId, metaMap) || baseFam === "claude") return "anthropic";
        if (
          report.ompGoogleUltra ||
          isAntigravityProvider(report.sourceId) ||
          baseFam === "better-paseo-antigravity" ||
          report.sourceId.toLowerCase().includes("gemini")
        ) {
          return "google";
        }
        return "other";
      };
      for (const r of attributed.reports) {
        const slotMeta =
          metaMap.get(r.sourceId) ?? this.lastKnownGoodConfigMeta.get(r.sourceId) ?? null;
        const hostCat = this.hostProvidersCache?.catalog.find((c) => c.id === r.sourceId) ?? null;
        const isActiveHostProvider = Boolean(
          hostCat
            ? !hostCat.disabled &&
              (hostCat.available || this.hostProvidersCache!.availableProviders.has(r.sourceId))
            : this.hostProvidersCache?.availableProviders.has(r.sourceId),
        );
        const isDisabledHostProvider = Boolean(
          hostCat?.disabled || this.hostProvidersCache?.disabledProviders.has(r.sourceId),
        );
        // Ignore passive usage sources neither configured in config.json nor active/disabled as a Paseo host provider (e.g. cursor).
        if (!slotMeta && !isActiveHostProvider && !isDisabledHostProvider) continue;
        const baseFam = slotMeta?.baseFamily ?? inferBaseFamilyFromId(r.sourceId);
        const slotKey = r.sourceId === "omp" && r.ompGoogleUltra ? "omp:google-ai-ultra" : r.sourceId;
        const family = mapHealthFamily(r, baseFam);
        if (
          slotMeta?.enabled === false ||
          isDisabledHostProvider ||
          isFamilyDisabled(baseFam, liveDisabledFamilies)
        ) {
          authObservations.push({
            slotKey,
            family,
            status: "disabled",
            problemKind: null,
            lowBalance: false,
            fresh: false,
            observedAtIso,
          });
          continue;
        }
        if (r._manual && r.status === "unavailable" && r._problemKind === "not_fetched") {
          authObservations.push({
            slotKey,
            family,
            status: "manual_not_fetched",
            problemKind: null,
            lowBalance: false,
            fresh: false,
            observedAtIso,
          });
          continue;
        }
        const pkRaw = r._problemKind ?? r.ompGoogleProblem ?? null;
        const authProblem: ProviderAuthProblemKind | null =
          pkRaw === "rejected" || pkRaw === "expired" || pkRaw === "unauthenticated"
            ? pkRaw
            : r.authStatus === "unauthenticated"
              ? "unauthenticated"
              : null;
        // Anchor observations strictly to real upstream fetch completion timestamps so repeated
        // reads of Paseo's cached report never fabricate a new failure attempt.
        const upstreamSampleTs = r._authFetchedAt || r.observedAt || null;
        const fresh = !r._refreshDeferred && Boolean(upstreamSampleTs);
        const effObservedAt = upstreamSampleTs ?? observedAtIso;
        if (r.status === "unavailable" && authProblem !== null) {
          authObservations.push({
            slotKey,
            family,
            status: "auth_failed",
            problemKind: authProblem,
            lowBalance: false,
            fresh,
            observedAtIso: effObservedAt,
          });
        } else if (r.status === "available") {
          authObservations.push({
            slotKey,
            family,
            status: "ok",
            problemKind: null,
            lowBalance: false,
            fresh,
            observedAtIso: effObservedAt,
          });
        } else {
          authObservations.push({
            slotKey,
            family,
            status: "unknown",
            problemKind: null,
            lowBalance: false,
            fresh: false,
            observedAtIso: effObservedAt,
          });
        }
      }

      this.notifyObservations(preMergeEvidence, now);
      this.notifyRefreshCycle({
        source: "base",
        refreshSeq,
        nowMs: now,
        failed: baseProbeFailed && preMergeEvidence.length === 0,
        refreshedProviders: refreshedBaseProviders,
        samples: preMergeEvidence,
        authObservations,
      });

      if (!runInlineCodexExtras && shouldProbeCodexExtras && !metadataUnavailable && combined.length > 0 && !isStaleOrDisposed()) {
        this.scheduleDetachedCodexExtrasRefresh({
          metaList,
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
      this.hostProvidersCache.hasLoadingProviders === true ||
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
    let hasLoadingProviders = false;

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
        hasLoadingProviders = list.some(
          (entry) =>
            entry.enabled !== false &&
            entry.status === "loading" &&
            (entry.provider ?? entry.id) !== SMART_ROUTER_PROVIDER_ID,
        );
      }
      const mapModels = (rawModels: SnapshotProviderEntry["models"]) =>
        (rawModels ?? []).map((m) => ({
          id: m.id,
          label: m.label?.trim() || m.id,
          ...(Array.isArray(m.thinkingOptions)
            ? { thinkingOptions: m.thinkingOptions.map((t) => ({ id: t.id, label: t.label?.trim() || t.id })) }
            : {}),
          ...(m.defaultThinkingOptionId !== undefined ? { defaultThinkingOptionId: m.defaultThinkingOptionId } : {}),
        }));
      const collectThinking = (
        top: SnapshotProviderEntry["thinkingOptions"],
        models: ReturnType<typeof mapModels>,
      ) => {
        const seen = new Map<string, string>();
        for (const t of top ?? []) if (t?.id && !seen.has(t.id)) seen.set(t.id, t.label?.trim() || t.id);
        for (const m of models) {
          for (const t of m.thinkingOptions ?? []) if (t?.id && !seen.has(t.id)) seen.set(t.id, t.label?.trim() || t.id);
        }
        return Array.from(seen.entries()).map(([tid, label]) => ({ id: tid, label }));
      };

      for (const entry of list ?? []) {
        const id = (entry.provider ?? entry.id ?? "").trim();
        if (!id || id === SMART_ROUTER_PROVIDER_ID) continue;
        const disabled = disabledProviders.has(id) || entry.enabled === false;
        if (disabled) disabledProviders.add(id);
        const available =
          !disabled &&
          (entry.available === true || entry.status === "ready" || entry.status === "available");
        if (available) availableProviders.add(id);
        const models = mapModels(entry.models);
        catalog.push({
          id,
          label: entry.label?.trim() || id,
          available,
          disabled,
          models,
          modes: (entry.modes ?? []).map((m) => ({
            id: m.id,
            label: m.label?.trim() || m.id,
            ...(typeof m.permissionTier === "string" ? { permissionTier: m.permissionTier } : {}),
            ...(typeof m.isUnattended === "boolean" ? { isUnattended: m.isUnattended } : {}),
          })),
          ...(typeof entry.defaultModeId === "string" && entry.defaultModeId.trim()
            ? { defaultModeId: entry.defaultModeId.trim() }
            : {}),
          thinkingOptions: collectThinking(entry.thinkingOptions, models),
        });
      }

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
                ])) as { models?: SnapshotProviderEntry["models"] } | null;
                if (!res || !Array.isArray(res.models) || res.models.length === 0) return;
                entry.models = mapModels(res.models);
                if (entry.thinkingOptions.length === 0) {
                  entry.thinkingOptions = collectThinking(undefined, entry.models);
                }
              } catch {}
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
          const existing = catalog.find((c) => c.id === id);
          if (existing) {
            if (available && !existing.disabled) {
              existing.available = true;
            }
            if (entry.label?.trim() && existing.label === id) {
              existing.label = entry.label.trim();
            }
          } else {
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
      hasLoadingProviders,
    });
  }
}
