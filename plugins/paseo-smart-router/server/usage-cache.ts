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
  type ProviderRuntimeMeta,
} from "../shared/provider-family";
import type { HostProviderCatalogEntry } from "../shared/rpc";
import {
  isProtectedPaidCreditsReport,
  type NormalizedUsageBalance,
  type NormalizedUsageReport,
  type NormalizedUsageWindow,
} from "../shared/usage-types";
import { resolvePaseoHome, resolvePluginDataDir } from "./paths";
import {
  probeExtendedProfileUsages,
  readHostProviderMetaResult,
  type HostProviderMetaResult,
} from "./profile-usage-probe";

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

function filterOutSelf(reports: NormalizedUsageReport[]): NormalizedUsageReport[] {
  return reports.filter((r) => r.sourceId !== SMART_ROUTER_PROVIDER_ID);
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

function dedupeUsageReports(reports: NormalizedUsageReport[]): NormalizedUsageReport[] {
  const grouped = new Map<string, NormalizedUsageReport[]>();
  for (const r of reports) {
    const list = grouped.get(r.sourceId) ?? [];
    list.push(r);
    grouped.set(r.sourceId, list);
  }
  const result: NormalizedUsageReport[] = [];
  for (const [sourceId, list] of grouped) {
    if (list.length === 1) {
      result.push(list[0]!);
      continue;
    }
    // Preserve conflicting duplicate reports if any is protected or differs in identity so
    // routing can fail-closed rather than mixing healthy/free reports under the same sourceId.
    const signatures = new Set(
      list.map(
        (r) =>
          `${r.planLabel ?? ""}|${r.accountLabel ?? ""}|${isProtectedPaidCreditsReport(r) ? "1" : "0"}`,
      ),
    );
    if (signatures.size === 1) {
      const preferred = list.find((r) => r.status === "available") ?? list[0]!;
      result.push(preferred);
    } else {
      // Keep both so routing detects ambiguity and never lets a protected free account hide behind a paid report.
      for (const r of list) {
        if (r.sourceId === sourceId) result.push(r);
      }
    }
  }
  return result;
}

export class SmartRouterUsageCache {
  private reports: NormalizedUsageReport[] = [];
  private fetchedAtMs = 0;
  private usageEpoch = 0;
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
  private readonly listeners = new Set<() => void>();
  private disposed = false;

  constructor(
    private readonly deps?: {
      statePath?: string;
      now?: () => number;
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

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notifyListeners(): void {
    if (this.disposed) return;
    for (const listener of this.listeners) {
      try {
        listener();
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

    for (const item of configMeta) {
      const report = reportById.get(item.id);
      byId.set(item.id, {
        ...item,
        accountLabel: report?.accountLabel ?? item.accountLabel ?? null,
        authStatus:
          report?.authStatus && report.authStatus !== "unknown"
            ? report.authStatus
            : item.authStatus,
      });
    }

    for (const cat of this.hostProvidersCache?.catalog ?? []) {
      if (cat.id === SMART_ROUTER_PROVIDER_ID || byId.has(cat.id)) continue;
      const report = reportById.get(cat.id);
      byId.set(cat.id, {
        id: cat.id,
        label: cat.label || cat.id,
        extendsProvider: null,
        baseFamily: inferBaseFamilyFromId(cat.id),
        enabled: !cat.disabled,
        isCustomProfile: false,
        billingMode: "subscription",
        hasApiKeyEnv: false,
        baseUrlHost: null,
        isolatedHomePath: null,
        authStatus: report?.authStatus ?? (cat.available ? "authenticated" : "unknown"),
        accountLabel: report?.accountLabel ?? null,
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
    if (this.deps?.readProviderMetaResult) {
      const res = await this.deps.readProviderMetaResult().catch(() => ({ meta: [], readError: true }));
      this.providerMetaCache = res.meta;
      this.providerMetaReadError = res.readError;
    } else if (this.deps?.readProviderMeta) {
      try {
        this.providerMetaCache = await this.deps.readProviderMeta();
        this.providerMetaReadError = false;
      } catch {
        this.providerMetaCache = [];
        this.providerMetaReadError = true;
      }
    } else {
      const res = await readHostProviderMetaResult().catch(() => ({ meta: [], readError: true }));
      this.providerMetaCache = res.meta;
      this.providerMetaReadError = res.readError;
    }
    this.providerMetaFetchedAtMs = this.nowMs();
    return this.mergeProviderMetaWithRuntime(this.providerMetaCache);
  }

  invalidateHostProviders(changedProviderId?: string): void {
    this.invalidationSeq += 1;
    this.usageEpoch += 1;
    this.hostProvidersCache = null;
    this.hostProvidersFetchedAtMs = 0;
    this.providerMetaCache = null;
    this.providerMetaReadError = false;
    this.providerMetaFetchedAtMs = 0;
    this.fetchedAtMs = 0;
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
    this.notifyListeners();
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
            this.notifyListeners();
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
      const cleanedBase = filterOutSelf(baseReports);
      const availableBaseIds = new Set(
        cleanedBase.filter((r) => r.status === "available").map((r) => r.sourceId),
      );
      const extendedReports = await probeExtended(metaList, availableBaseIds).catch(() => []);
      const combined = dedupeUsageReports(filterOutSelf([...cleanedBase, ...extendedReports]));
      // Reject stale out-of-order probe responses after invalidation or a newer force refresh,
      // forwarding callers to the newer in-flight probe instead of returning stale pre-login data.
      if (epoch < this.usageEpoch) {
        return this.inFlightUsage && this.inFlightUsage !== run
          ? this.inFlightUsage
          : this.reports;
      }
      if (combined.length > 0) {
        this.reports = combined;
        this.fetchedAtMs = this.nowMs();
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
        this.notifyListeners();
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

  async getHostProviders(paseo: Paseo | null): Promise<HostProvidersState> {
    if (paseo) this.paseoRef = paseo;
    if (
      this.inFlightHostProviders &&
      this.inFlightHostProvidersInvalidationSeq === this.invalidationSeq
    ) {
      return this.inFlightHostProviders;
    }
    const startInvalidationSeq = this.invalidationSeq;
    const run = this.fetchHostProviders(paseo ?? this.paseoRef).finally(() => {
      if (this.inFlightHostProviders === run) {
        this.inFlightHostProviders = null;
        this.inFlightHostProvidersInvalidationSeq = -1;
      }
    });
    this.inFlightHostProviders = run;
    this.inFlightHostProvidersInvalidationSeq = startInvalidationSeq;
    return run;
  }

  private async fetchHostProviders(api: Paseo | null): Promise<HostProvidersState> {
    const disabledProviders = await (
      this.deps?.readDisabledProviders ?? readLocalDisabledProviders
    )().catch(() => new Set<string>());
    const availableProviders = new Set<string>();
    const catalog: HostProviderCatalogEntry[] = [];

    if (!api?.providers) {
      const state: HostProvidersState = {
        availableProviders,
        disabledProviders,
        catalog,
        snapshotLoaded: false,
      };
      this.hostProvidersCache = state;
      this.hostProvidersFetchedAtMs = this.nowMs();
      this.notifyListeners();
      return state;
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

    const state: HostProvidersState = {
      availableProviders,
      disabledProviders,
      catalog,
      snapshotLoaded,
    };
    this.hostProvidersCache = state;
    this.hostProvidersFetchedAtMs = this.nowMs();
    this.notifyListeners();
    return state;
  }
}
