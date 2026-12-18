import { randomBytes } from "node:crypto";
import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { execCommand, type PluginHandlerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import { SMART_ROUTER_PROVIDER_ID } from "../shared/settings";
import {
  buildProviderMetaMap,
  inferBaseFamilyFromId,
  isCodexFamily,
  isFamilyDisabled,
  type ProviderBaseFamily,
  type ProviderRuntimeMeta,
} from "../shared/provider-family";
import type { HostProviderCatalogEntry } from "../shared/rpc";
import {
  isProtectedPaidCreditsReport,
  type NormalizedUsageBalance,
  type NormalizedUsageReport,
  type NormalizedUsageWindow,
} from "../shared/usage-types";
import { DEEPSEEK_USAGE_SOURCE_ID } from "./deepseek-usage-source";
import { probeExtendedProfileUsages } from "./engine-profile-probes";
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
const CLI_TIMEOUT_MS = 15_000;
const SDK_TIMEOUT_MS = 6_000;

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
  sourceId: z.string(),
  account: z
    .object({
      label: z.string().nullable().optional(),
    })
    .nullable()
    .optional(),
  report: z
    .object({
      status: z.string(),
      planLabel: z.string().nullable().optional(),
      windows: z.array(usageWindowSchema).optional(),
      balances: z.array(usageBalanceSchema).nullable().optional(),
    })
    .optional(),
});

const cliUsageOutputSchema = z.array(cliUsageEntrySchema);

const routerStateSchema = z.object({
  lastCodexFastOn: z.boolean().optional(),
  lastCodexFastOnByProvider: z.record(z.string(), z.boolean()).optional(),
  protectedProviders: z.array(z.string()).optional(),
  updatedAt: z.string().optional(),
});

function normalizeWindows(
  raw: readonly z.output<typeof usageWindowSchema>[] | undefined,
): NormalizedUsageWindow[] {
  return (raw ?? []).map((w) => ({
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
  }));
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
]);

function filterOutSelf(reports: NormalizedUsageReport[]): NormalizedUsageReport[] {
  return reports.filter((r) => !SMART_ROUTER_OWNED_USAGE_SOURCE_IDS.has(r.sourceId));
}

function parseCliUsageJson(stdout: string): NormalizedUsageReport[] | null {
  try {
    const parsed = cliUsageOutputSchema.safeParse(JSON.parse(stdout));
    if (!parsed.success) return null;
    return filterOutSelf(
      parsed.data.map((entry) => {
        const status = normalizeStatus(entry.report?.status);
        return {
          sourceId: entry.sourceId,
          status,
          planLabel: entry.report?.planLabel?.trim() || null,
          accountLabel: entry.account?.label?.trim() || null,
          authStatus: status === "available" ? ("authenticated" as const) : ("unknown" as const),
          windows: normalizeWindows(entry.report?.windows),
          balances: normalizeBalances(entry.report?.balances),
        };
      }),
    );
  } catch {
    return null;
  }
}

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
    };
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
  providers?: {
    listUsage?(options?: { requestId?: string }): Promise<{
      providers?: Array<{
        providerId?: string;
        sourceId?: string;
        status?: string;
        planLabel?: string | null;
        windows?: Array<{
          id: string;
          label?: string;
          usedPct?: number | null;
          remainingPct?: number | null;
          resetsAt?: string | null;
          durationSeconds?: number | null;
        }>;
        balances?: Array<{
          id: string;
          label?: string;
          remaining?: number | null;
          unit?: string;
        }>;
      }>;
    }>;
  };
}

export async function probeLiveUsageDirect(
  paseo: UsageProbeLike | null,
  options?: { forceRefresh?: boolean; preferSdk?: boolean },
): Promise<NormalizedUsageReport[]> {
  const trySdk = async (): Promise<NormalizedUsageReport[]> => {
    if (!paseo?.providers?.listUsage) return [];
    try {
      const payload = await Promise.race([
        paseo.providers.listUsage({}),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), SDK_TIMEOUT_MS)),
      ]);
      if (!payload || !Array.isArray(payload.providers)) return [];
      return filterOutSelf(
        payload.providers
          .map((p) => {
            const sourceId = (p.sourceId ?? p.providerId ?? "").trim();
            if (!sourceId) return null;
            return {
              sourceId,
              status: normalizeStatus(p.status),
              planLabel: p.planLabel?.trim() || null,
              windows: normalizeWindows(p.windows),
              balances: normalizeBalances(p.balances),
            };
          })
          .filter((entry): entry is NormalizedUsageReport => entry !== null),
      );
    } catch {
      return [];
    }
  };

  const tryCli = async (): Promise<NormalizedUsageReport[]> => {
    const args = options?.forceRefresh
      ? ["usage", "ls", "--refresh", "--json"]
      : ["usage", "ls", "--json"];
    try {
      const result = await execCommand("paseo", args, {
        timeout: CLI_TIMEOUT_MS,
        env: buildProbeEnv(),
      });
      if (result.stdout.trim()) {
        const parsed = parseCliUsageJson(result.stdout);
        if (parsed && parsed.length > 0) return parsed;
      }
    } catch {
    }
    return [];
  };

  // Prefer `paseo usage ls --json` because it returns both built-in providers and plugin
  // UsageSources (such as better-paseo-antigravity), whereas legacy `providers.listUsage`
  // can omit plugin-provided usage sources. Safe because smart-router's own UsageSource
  // reads only cached snapshots and never re-enters this probe.
  const cli = await tryCli();
  if (cli.length > 0) return cli;
  if (options?.preferSdk !== false) {
    return trySdk();
  }
  return [];
}

export interface HostProvidersState {
  availableProviders: Set<string>;
  disabledProviders: Set<string>;
  catalog: HostProviderCatalogEntry[];
  snapshotLoaded: boolean;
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
      const existing = byId.get(w.id);
      if (!existing) {
        byId.set(w.id, w);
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
        byId.set(w.id, w);
      } else if (existingUsed !== null && nextUsed !== null && nextUsed > existingUsed) {
        byId.set(w.id, w);
      }
    }
  }
  return Array.from(byId.values());
}

function mergeOrderIndependentBalances(
  list: readonly NormalizedUsageReport[],
): NormalizedUsageBalance[] {
  const byId = new Map<string, NormalizedUsageBalance>();
  for (const report of list) {
    for (const b of report.balances) {
      if (!byId.has(b.id)) {
        byId.set(b.id, b);
      }
    }
  }
  return Array.from(byId.values());
}

function dedupeUsageReports(reports: NormalizedUsageReport[]): NormalizedUsageReport[] {
  const grouped = new Map<string, NormalizedUsageReport[]>();
  for (const r of reports) {
    const list = grouped.get(r.sourceId) ?? [];
    list.push(r);
    grouped.set(r.sourceId, list);
  }
  const result: NormalizedUsageReport[] = [];
  for (const [, list] of grouped) {
    if (list.length === 1) {
      result.push(list[0]!);
      continue;
    }

    // Detect REAL identity or billing/protection conflicts (never treating empty base metadata vs
    // enriched extended auth probe metadata as a conflict).
    const nonEmptyAccounts = new Set(
      list
        .map((r) => r.accountLabel?.trim().toLowerCase() ?? "")
        .filter((val) => val.length > 0),
    );
    const nonEmptyPlans = new Set(
      list.map((r) => r.planLabel?.trim().toLowerCase() ?? "").filter((val) => val.length > 0),
    );
    const hasProtected = list.some((r) => isProtectedPaidCreditsReport(r));
    const hasAvailableNonProtected = list.some(
      (r) => r.status === "available" && !isProtectedPaidCreditsReport(r),
    );
    const hasMetered = list.some((r) => r.billingHint === "metered");
    const hasSubscriptionWindows = list.some(
      (r) => r.billingHint !== "metered" && hasValidQuotaWindows(r),
    );

    const hasRealConflict =
      nonEmptyAccounts.size > 1 ||
      nonEmptyPlans.size > 1 ||
      (hasProtected && hasAvailableNonProtected) ||
      (hasMetered && hasSubscriptionWindows);

    if (hasRealConflict) {
      for (const r of list) {
        result.push(r);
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
    const mergedBalances = mergeOrderIndependentBalances(list);
    const status: NormalizedUsageReport["status"] = available
      ? "available"
      : errored && mergedAuth !== "unauthenticated"
        ? "error"
        : base.status;

    result.push({
      sourceId: base.sourceId,
      status,
      planLabel: mergedPlan,
      ...(mergedAccount !== null ? { accountLabel: mergedAccount } : { accountLabel: null }),
      ...(mergedAuth !== undefined ? { authStatus: mergedAuth } : {}),
      ...(hasMetered
        ? { billingHint: "metered" as const }
        : base.billingHint
          ? { billingHint: base.billingHint }
          : {}),
      ...(list.some((r) => r.hasUnknownCredits === true) ? { hasUnknownCredits: true } : {}),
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
        .map((w) => [w.id, w.usedPct, w.remainingPct, w.resetsAt]),
      bal: r.balances
        .slice()
        .sort((x, y) => x.id.localeCompare(y.id))
        .map((bal) => [bal.id, bal.remaining, bal.unit]),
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

export class SmartRouterUsageCache {
  private reports: NormalizedUsageReport[] = [];
  private fetchedAtMs = 0;
  private usageEpoch = 0;
  private providerMetaEpoch = 0;
  private hostProvidersEpoch = 0;
  private invalidationSeq = 0;
  private inFlightUsage: Promise<NormalizedUsageReport[]> | null = null;
  private inFlightUsageForce = false;
  private inFlightUsageInvalidationSeq = -1;
  private hostProvidersCache: HostProvidersState | null = null;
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
  private stateLoaded = false;
  private stateLoadPromise: Promise<void> | null = null;
  private readonly statePath: string;
  private paseoRef: Paseo | null = null;
  private warmupTimer: ReturnType<typeof setTimeout> | null = null;
  private backgroundRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  private periodicTimer: ReturnType<typeof setInterval> | null = null;
  private lastReportsFingerprint: string | null = null;
  private lastHostProvidersFingerprint: string | null = null;
  private readonly listeners = new Set<(event: UsageCacheChangeEvent) => void>();
  private disposed = false;

  constructor(
    private readonly deps?: {
      statePath?: string;
      now?: () => number;
      getDisabledFamilies?: () =>
        | ReadonlySet<ProviderBaseFamily>
        | readonly ProviderBaseFamily[];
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
        },
      ) => Promise<NormalizedUsageReport[]>;
    },
  ) {
    this.statePath = deps?.statePath ?? join(resolvePluginDataDir(), "router-state.json");
  }

  private nowMs(): number {
    return this.deps?.now ? this.deps.now() : Date.now();
  }

  rememberPaseo(paseo: Paseo): void {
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

  peekReports(): NormalizedUsageReport[] {
    return this.reports;
  }

  peekHostProviders(): HostProvidersState {
    if (this.hostProvidersCache) return this.hostProvidersCache;
    return {
      availableProviders: new Set<string>(),
      disabledProviders: new Set<string>(),
      catalog: [],
      snapshotLoaded: false,
    };
  }

  isHostProvidersStale(maxAgeMs = HOST_PROVIDERS_TTL_MS): boolean {
    return (
      !this.hostProvidersCache ||
      this.hostProvidersFetchedAtMs <= 0 ||
      this.nowMs() - this.hostProvidersFetchedAtMs > maxAgeMs
    );
  }

  scheduleBackgroundHostProvidersRefresh(): void {
    if (this.disposed || this.inFlightHostProviders || !this.paseoRef) return;
    void this.getHostProviders(this.paseoRef).catch(() => {});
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
    // Do not let invalidated/unfetched runtime reports overwrite freshly-read disk auth status.
    const reportsValid = this.fetchedAtMs > 0;
    if (reportsValid) {
      for (const r of this.reports) {
        reportById.set(r.sourceId, r);
      }
    }

    const disabledFamilies = this.deps?.getDisabledFamilies?.();
    for (const item of configMeta) {
      const report = reportById.get(item.id);
      byId.set(item.id, {
        ...item,
        accountLabel: report?.accountLabel ?? item.accountLabel ?? null,
        authStatus:
          report?.authStatus && report.authStatus !== "unknown"
            ? report.authStatus
            : item.authStatus,
        familyDisabledOnHost:
          item.familyDisabledOnHost ?? isFamilyDisabled(item.baseFamily, disabledFamilies),
      });
    }

    for (const cat of this.hostProvidersCache?.catalog ?? []) {
      if (cat.id === SMART_ROUTER_PROVIDER_ID || byId.has(cat.id)) continue;
      const report = reportById.get(cat.id);
      const baseFamily = inferBaseFamilyFromId(cat.id);
      byId.set(cat.id, {
        id: cat.id,
        label: cat.label || cat.id,
        extendsProvider: null,
        baseFamily,
        enabled: !cat.disabled,
        isCustomProfile: false,
        billingMode: "subscription",
        hasApiKeyEnv: false,
        baseUrlHost: null,
        isolatedHomePath: null,
        authStatus: report?.authStatus ?? (cat.available ? "authenticated" : "unknown"),
        accountLabel: report?.accountLabel ?? null,
        familyDisabledOnHost: isFamilyDisabled(baseFamily, disabledFamilies),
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
    const epoch = ++this.providerMetaEpoch;
    const disabledFamilies = this.deps?.getDisabledFamilies?.();
    let run: Promise<ProviderRuntimeMeta[]> | null = null;
    run = (async () => {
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
        const res = await readHostProviderMetaResult({ disabledFamilies }).catch(() => ({
          meta: [],
          readError: true,
        }));
        nextMeta = res.meta;
        nextReadError = res.readError;
      }

      // Guard against stale/error reads resolving after invalidation or a newer force refresh.
      if (epoch < this.providerMetaEpoch || startInvalidationSeq !== this.invalidationSeq) {
        if (this.inFlightProviderMeta && this.inFlightProviderMeta !== run) {
          return this.inFlightProviderMeta;
        }
        return this.mergeProviderMetaWithRuntime(this.providerMetaCache ?? []);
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

  invalidateHostProviders(changedProviderId?: string): void {
    this.invalidationSeq += 1;
    this.usageEpoch += 1;
    this.providerMetaEpoch += 1;
    this.hostProvidersEpoch += 1;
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
    }
  }

  isStale(maxAgeMs = FRESH_TTL_MS): boolean {
    if (this.reports.length === 0 || this.fetchedAtMs <= 0) return true;
    return this.nowMs() - this.fetchedAtMs > maxAgeMs;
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
    // Delay initial probe briefly so daemon plugin discovery completes before spawning `paseo usage ls`.
    this.warmupTimer = setTimeout(() => {
      this.warmupTimer = null;
      if (this.disposed) return;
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
  }

  getLastFetchedAtIso(): string | null {
    return this.fetchedAtMs > 0 ? new Date(this.fetchedAtMs).toISOString() : null;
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

  private async persistState(): Promise<void> {
    try {
      await mkdir(dirname(this.statePath), { recursive: true, mode: 0o700 });
      const tmp = `${this.statePath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
      const payload = JSON.stringify(
        {
          lastCodexFastOn: this.lastCodexFastOn,
          lastCodexFastOnByProvider: this.lastCodexFastOnByProvider,
          protectedProviders: Array.from(this.knownProtectedProviders).sort(),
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
        await rename(tmp, this.statePath);
      } catch {
        if (handle) await handle.close().catch(() => {});
        await rm(tmp, { force: true }).catch(() => {});
      }
    } catch {
    }
  }

  async setCodexFastState(fastOn: boolean, providerId = "codex"): Promise<void> {
    const sameLegacy = providerId !== "codex" || this.lastCodexFastOn === fastOn;
    const sameProvider = this.lastCodexFastOnByProvider[providerId] === fastOn;
    if (sameLegacy && sameProvider && this.stateLoaded) return;
    if (providerId === "codex" || this.lastCodexFastOn === undefined) {
      this.lastCodexFastOn = fastOn;
    }
    this.lastCodexFastOnByProvider[providerId] = fastOn;
    this.stateLoaded = true;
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
          if (changed) {
            this.notifyListeners("codex_fast", true);
          }
        }
      } catch {
      } finally {
        this.stateLoaded = true;
      }
    })();
    this.stateLoadPromise = run;
    try {
      await run;
    } finally {
      if (this.stateLoadPromise === run) this.stateLoadPromise = null;
    }
  }

  async getUsageForCreateHook(paseo: Paseo | null): Promise<NormalizedUsageReport[]> {
    if (paseo) this.rememberPaseo(paseo);
    const age = this.fetchedAtMs > 0 ? this.nowMs() - this.fetchedAtMs : Number.POSITIVE_INFINITY;
    if (this.reports.length > 0 && age <= FRESH_TTL_MS) {
      return this.reports;
    }
    if (this.reports.length > 0 && age <= STALE_TTL_MS) {
      void this.refreshUsage(paseo, { forceRefresh: false }).catch(() => {});
      return this.reports;
    }

    const pending = this.refreshUsage(paseo, { forceRefresh: false }).catch(() => this.reports);
    const bounded = await Promise.race([
      pending,
      new Promise<NormalizedUsageReport[]>((resolve) =>
        setTimeout(() => resolve(this.reports), HOOK_WAIT_BUDGET_MS),
      ),
    ]);
    return bounded;
  }

  async refreshUsage(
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
    run = (async () => {
      const [baseReports, metaList] = await Promise.all([
        probe(paseo ?? this.paseoRef, { forceRefresh: force }).catch(() => []),
        this.getProviderMeta(force).catch(() => []),
      ]);
      // Re-check epoch and live host disabledFamilies BEFORE spawning any extended CLI probes (H2).
      if (epoch < this.usageEpoch || startInvalidationSeq !== this.invalidationSeq) {
        return this.inFlightUsage && this.inFlightUsage !== run
          ? this.inFlightUsage
          : this.reports;
      }
      const liveDisabledFamilies = this.deps?.getDisabledFamilies?.();
      const cleanedBase = filterOutSelf(baseReports);
      // On forced refresh (e.g. post-login), always probe isolated custom slots directly instead of
      // skipping them when a stale base report claims `available` (H6).
      const availableBaseIds = force
        ? new Set<string>()
        : new Set(cleanedBase.filter((r) => r.status === "available").map((r) => r.sourceId));
      const extendedReports = await probeExtended(metaList, availableBaseIds, {
        disabledFamilies: liveDisabledFamilies,
      }).catch(() => []);
      const combined = dedupeUsageReports(filterOutSelf([...cleanedBase, ...extendedReports]));
      // Reject stale out-of-order probe responses after invalidation or a newer force refresh,
      // forwarding callers to the newer in-flight probe instead of returning stale pre-login data.
      if (epoch < this.usageEpoch || startInvalidationSeq !== this.invalidationSeq) {
        return this.inFlightUsage && this.inFlightUsage !== run
          ? this.inFlightUsage
          : this.reports;
      }
      if (combined.length > 0) {
        const prevFingerprint = this.lastReportsFingerprint;
        const nextFingerprint = fingerprintUsageReports(combined);
        this.reports = combined;
        this.fetchedAtMs = this.nowMs();
        this.lastReportsFingerprint = nextFingerprint;
        // Update persisted Codex Free/credits protection state so cold starts stay protected.
        const metaMap = buildProviderMetaMap(metaList);
        let protectedChanged = false;
        const reportsById = new Map<string, NormalizedUsageReport[]>();
        for (const r of combined) {
          const list = reportsById.get(r.sourceId) ?? [];
          list.push(r);
          reportsById.set(r.sourceId, list);
        }
        for (const [sourceId, list] of reportsById) {
          if (!isCodexFamily(sourceId, metaMap)) continue;
          const anyProtected = list.some((r) => isProtectedPaidCreditsReport(r));
          const allAvailableSafe =
            list.length === 1 && list[0]!.status === "available" && !anyProtected;
          if (anyProtected && !this.knownProtectedProviders.has(sourceId)) {
            this.knownProtectedProviders.add(sourceId);
            protectedChanged = true;
          } else if (allAvailableSafe && this.knownProtectedProviders.has(sourceId)) {
            this.knownProtectedProviders.delete(sourceId);
            protectedChanged = true;
          }
        }
        if (protectedChanged) {
          void this.persistState();
        }
        if (prevFingerprint === null) {
          this.notifyListeners("usage", true);
        } else if (nextFingerprint !== prevFingerprint) {
          this.notifyListeners("usage", false);
        }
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
    if (paseo) this.paseoRef = paseo;
    const force = options?.forceRefresh === true;
    if (
      !force &&
      this.hostProvidersCache &&
      this.hostProvidersFetchedAtMs > 0 &&
      this.nowMs() - this.hostProvidersFetchedAtMs <= HOST_PROVIDERS_TTL_MS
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
      paseo ?? this.paseoRef,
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
      });
    }

    let snapshotLoaded = false;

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
      const snap = (await Promise.race([
        api.providers.snapshot(),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 4_000)),
      ])) as {
        entries?: SnapshotProviderEntry[];
        providers?: SnapshotProviderEntry[];
      } | null;

      const list = Array.isArray(snap?.entries)
        ? snap.entries
        : Array.isArray(snap?.providers)
          ? snap.providers
          : null;
      if (list !== null) {
        snapshotLoaded = true;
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
    });
  }
}
