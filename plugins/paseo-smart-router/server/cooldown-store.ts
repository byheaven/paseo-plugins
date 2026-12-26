import { randomBytes } from "node:crypto";
import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import { ultraMonthlyWindow } from "../shared/omp-quota";
import {
  providerCooldownEntrySchema,
  sanitizeCooldownReason,
  type CooldownModelPool,
  type CooldownWindowKind,
  type ProviderCooldownEntry,
  type ProviderRuntimeMeta,
} from "../shared/provider-family";
import {
  DEFAULT_SESSION_CUTOFF_PCT,
  DEFAULT_THAW_BELOW_PCT,
  DEFAULT_WEEKLY_CUTOFF_PCT,
} from "../shared/settings";
import {
  MAX_CONFIRMATION_SPAN_MS,
  evaluateCooldownThawCandidate,
  type ProviderObservationEvidence,
  type ProviderWindowCapabilities,
  type TrackedWindowKind,
} from "../shared/quota-rebound";
import type { NormalizedUsageReport } from "../shared/usage-types";
import { resolvePluginDataDir } from "./paths";

const pendingThawSchema = z.object({
  firstRefreshSeq: z.number().int(),
  firstObservedAtMs: z.number(),
  firstProbeId: z.string().min(1).max(128),
  accountKey: z.string().nullable(),
});

const cooldownFileSchema = z.object({
  version: z.literal(1),
  entries: z.array(providerCooldownEntrySchema),
  thawPending: z.record(z.string(), pendingThawSchema).catch({}),
});

type PendingThawConfirmation = z.output<typeof pendingThawSchema>;

export interface ThawedCooldownEvent {
  provider: string;
  scope?: ProviderCooldownEntry["scope"];
  windowKind: TrackedWindowKind;
  windowId?: string;
  modelPool?: CooldownModelPool;
  accountKey: string | null;
  observedAtMs: number;
  reason: string;
}

function cooldownKey(
  entry: Pick<ProviderCooldownEntry, "provider" | "scope" | "modelPool" | "windowKind" | "windowId">,
): string {
  if (entry.scope) return `${entry.provider}/${entry.scope}`;
  const parts = [entry.provider];
  if (entry.modelPool) parts.push(`pool:${entry.modelPool}`);
  if (entry.windowId) {
    parts.push(`id:${entry.windowId}`);
  } else if (entry.windowKind && entry.windowKind !== "unknown") {
    parts.push(`win:${entry.windowKind}`);
  }
  return parts.join("#");
}

export class CooldownStore {
  private readonly filePath: string;
  private loaded = false;
  private loadPromise: Promise<void> | null = null;
  private entries = new Map<string, ProviderCooldownEntry>();
  private thawPending = new Map<string, PendingThawConfirmation>();
  private readonly listeners = new Set<() => void>();
  private nextExpiryTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;
  private writes = Promise.resolve();
  private mutations: Promise<unknown> = Promise.resolve();

  constructor(filePath?: string) {
    this.filePath = filePath ?? join(resolvePluginDataDir(), "cooldowns.json");
  }

  private runSerialized<T>(work: () => Promise<T>): Promise<T> {
    const next = this.mutations.then(work, work);
    this.mutations = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private scheduleNextExpiry(nowMs = Date.now()): void {
    if (this.nextExpiryTimer) {
      clearTimeout(this.nextExpiryTimer);
      this.nextExpiryTimer = null;
    }
    if (this.disposed) return;
    let soonestMs = Number.POSITIVE_INFINITY;
    for (const entry of this.entries.values()) {
      const untilMs = Date.parse(entry.untilIso);
      if (Number.isFinite(untilMs) && untilMs > nowMs && untilMs < soonestMs) {
        soonestMs = untilMs;
      }
    }
    if (!Number.isFinite(soonestMs)) return;
    const delayMs = Math.max(50, Math.min(soonestMs - nowMs + 50, 2_147_483_647));
    this.nextExpiryTimer = setTimeout(() => {
      this.nextExpiryTimer = null;
      if (this.disposed) return;
      const now = Date.now();
      const changed = this.pruneExpired(now);
      if (changed) {
        void this.persist().catch(() => {});
        this.notify();
      }
      this.scheduleNextExpiry(now);
    }, delayMs);
    this.nextExpiryTimer.unref?.();
  }

  dispose(): void {
    this.disposed = true;
    if (this.nextExpiryTimer) {
      clearTimeout(this.nextExpiryTimer);
      this.nextExpiryTimer = null;
    }
    this.thawPending.clear();
    this.listeners.clear();
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notify(): void {
    for (const listener of this.listeners) {
      try {
        listener();
      } catch {
      }
    }
  }

  private pruneExpired(nowMs: number): boolean {
    let changed = false;
    for (const [key, entry] of this.entries) {
      const untilMs = Date.parse(entry.untilIso);
      if (!Number.isFinite(untilMs) || untilMs <= nowMs) {
        this.entries.delete(key);
        this.thawPending.delete(key);
        changed = true;
      }
    }
    return changed;
  }

  async ensureLoaded(nowMs = Date.now()): Promise<void> {
    if (this.loaded) return;
    if (this.loadPromise) {
      await this.loadPromise;
      return;
    }

    const run = (async () => {
      let dirty = false;
      try {
        const raw = await readFile(this.filePath, "utf8");
        const parsed = cooldownFileSchema.safeParse(JSON.parse(raw));
        if (parsed.success) {
          for (const entry of parsed.data.entries) {
            const safeReason = sanitizeCooldownReason(entry.reason);
            if (safeReason !== entry.reason) dirty = true;
            this.entries.set(cooldownKey(entry), {
              ...entry,
              reason: safeReason,
            });
          }
          for (const [key, pending] of Object.entries(parsed.data.thawPending)) {
            if (this.entries.has(key)) this.thawPending.set(key, pending);
          }
          if (this.pruneExpired(nowMs)) dirty = true;
        }
        this.loaded = true;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | null)?.code;
        if (code === "ENOENT") {
          this.loaded = true;
        } else {
          console.warn("[smart-router:cooldown] failed to read cooldown file", err);
          this.loaded = true;
        }
      }
      if (dirty) {
        await this.persist();
      }
      this.scheduleNextExpiry(nowMs);
    })();

    this.loadPromise = run;
    try {
      await run;
    } finally {
      if (this.loadPromise === run) {
        this.loadPromise = null;
      }
    }
  }

  private persist(): Promise<void> {
    // Concurrent quota stops must reach disk in the same order as memory.
    this.writes = this.writes.then(() => this.writeSnapshot()).catch(() => {
      console.warn("[smart-router:cooldown] could not persist cooldowns");
    });
    return this.writes;
  }

  private async writeSnapshot(): Promise<void> {
    // Sort ascending by `untilIso` so an older plugin version loading multi-window entries for one
    // provider retains the longest protection when overwriting into its provider-only Map (M8).
    const sortedEntries = Array.from(this.entries.values()).sort((a, b) => {
      const aMs = Date.parse(a.untilIso);
      const bMs = Date.parse(b.untilIso);
      if (Number.isFinite(aMs) && Number.isFinite(bMs) && aMs !== bMs) return aMs - bMs;
      return a.provider.localeCompare(b.provider);
    });
    const payload = {
      version: 1 as const,
      entries: sortedEntries,
      thawPending: Object.fromEntries(this.thawPending),
    };
    const dir = dirname(this.filePath);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const tmp = `${this.filePath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
    let handle: Awaited<ReturnType<typeof open>> | null = null;
    try {
      handle = await open(tmp, "wx", 0o600);
      await handle.writeFile(`${JSON.stringify(payload, null, 2)}\n`, "utf8");
      await handle.close();
      handle = null;
      await rename(tmp, this.filePath);
    } catch (err) {
      if (handle) {
        await handle.close().catch(() => {});
      }
      await rm(tmp, { force: true }).catch(() => {});
      throw err;
    }
  }

  peekActive(nowMs = Date.now()): ProviderCooldownEntry[] {
    const changed = this.pruneExpired(nowMs);
    if (changed) {
      void this.persist().catch(() => {});
      this.notify();
      this.scheduleNextExpiry(nowMs);
    }
    return Array.from(this.entries.values());
  }

  async listActive(nowMs = Date.now()): Promise<ProviderCooldownEntry[]> {
    await this.ensureLoaded(nowMs);
    const changed = this.pruneExpired(nowMs);
    if (changed) {
      await this.persist();
      this.notify();
      this.scheduleNextExpiry(nowMs);
    }
    return Array.from(this.entries.values());
  }

  async observeOmpQuota(
    reports: readonly NormalizedUsageReport[],
    nowMs: number,
    monthlyError = false,
    cutoffPct: number = DEFAULT_WEEKLY_CUTOFF_PCT,
  ): Promise<void> {
    await this.runSerialized(async () => {
      const window = ultraMonthlyWindow(reports, nowMs, cutoffPct);
      await this.ensureLoaded(nowMs);
      const current = this.entries.get("omp/google-ai-ultra");
      const currentUntilMs = current ? Date.parse(current.untilIso) : Number.NaN;
      const currentActive = Number.isFinite(currentUntilMs) && currentUntilMs > nowMs;

      if (monthlyError) {
        const targetUntilMs =
          window?.reset ??
          (currentActive ? Math.max(currentUntilMs, nowMs + 6 * 3_600_000) : nowMs + 6 * 3_600_000);
        if (
          currentActive &&
          current!.trigger === "explicit_error" &&
          currentUntilMs === targetUntilMs
        ) {
          await this.writes;
          return;
        }
        await this.setCooldownUnlocked({
          provider: "omp",
          scope: "google-ai-ultra",
          nowMs,
          untilMs: targetUntilMs,
          reason: "Google AI Ultra 月度额度达限",
          trigger: "explicit_error",
          windowKind: "monthly",
          windowId: "monthly",
          ...(window?.reset ? { resetsAt: new Date(window.reset).toISOString() } : {}),
        });
        return;
      }

      if (window?.exhausted) {
        if (currentActive && current!.trigger === "explicit_error") {
          await this.writes;
          return;
        }
        const targetUntilMs = window.reset ?? nowMs + 6 * 3_600_000;
        if (
          currentActive &&
          current!.trigger === "threshold" &&
          current!.observedUsedPct === window.used &&
          (!window.reset || currentUntilMs === window.reset)
        ) {
          await this.writes;
          return;
        }
        await this.setCooldownUnlocked({
          provider: "omp",
          scope: "google-ai-ultra",
          nowMs,
          untilMs: targetUntilMs,
          reason: "Google AI Ultra 月度额度达限",
          trigger: "threshold",
          observedUsedPct: window.used,
          windowKind: "monthly",
          windowId: "monthly",
          ...(window.reset ? { resetsAt: new Date(window.reset).toISOString() } : {}),
        });
        return;
      }
      // Telemetry-driven thaw of OMP threshold cooldowns goes through `observeSamplesForThaw`
      // (requiring two independent fresh readings below thawBelowPct) so single-reading glitches
      // or stale caches cannot bypass confirmation (H3). Active policy cutoff raises stay handled
      // immediately by `reconcileOmpThresholdCooldown`.
    });
  }

  async reconcileOmpThresholdCooldown(
    cutoffPct: number,
    nowMs = Date.now(),
  ): Promise<boolean> {
    if (!Number.isFinite(cutoffPct)) return false;
    return this.runSerialized(async () => {
      await this.ensureLoaded(nowMs);
      const current = this.entries.get("omp/google-ai-ultra");
      if (
        !current ||
        Date.parse(current.untilIso) <= nowMs ||
        current.trigger !== "threshold" ||
        typeof current.observedUsedPct !== "number" ||
        !Number.isFinite(current.observedUsedPct)
      ) {
        return false;
      }
      if (current.observedUsedPct < cutoffPct) {
        return this.clearCooldownUnlocked("omp", nowMs, "google-ai-ultra");
      }
      return false;
    });
  }

  /**
   * Evaluates pre-merge fresh usage observations against active cooldowns and clears any blocking
   * entry proven healthy by TWO independent fresh post-`setAt` readings below `thawBelowPct`
   * (H1–H6). Returns thawed events strictly AFTER the internal mutation lock releases (H9).
   */
  async observeSamplesForThaw(
    samples: readonly ProviderObservationEvidence[],
    options: {
      nowMs?: number;
      thawBelowPct?: number;
      weeklyCutoffPct?: number;
      sessionCutoffPct?: number;
      getCapabilities?: (provider: string, accountKey: string | null) => ProviderWindowCapabilities | undefined;
      providerMeta?: ReadonlyMap<string, ProviderRuntimeMeta> | readonly ProviderRuntimeMeta[] | null;
    } = {},
  ): Promise<ThawedCooldownEvent[]> {
    if (samples.length === 0) return [];
    const nowMs = options.nowMs ?? Date.now();
    const thawBelowPct = options.thawBelowPct ?? DEFAULT_THAW_BELOW_PCT;
    const weeklyCutoffPct = options.weeklyCutoffPct ?? DEFAULT_WEEKLY_CUTOFF_PCT;
    const sessionCutoffPct = options.sessionCutoffPct ?? DEFAULT_SESSION_CUTOFF_PCT;

    return this.runSerialized(async () => {
      await this.ensureLoaded(nowMs);
      const pruned = this.pruneExpired(nowMs);
      const thawed: ThawedCooldownEvent[] = [];
      let mutated = pruned;
      let pendingChanged = false;

      for (const [key, entry] of Array.from(this.entries.entries())) {
        const matchingSamples = samples.filter(
          (s) =>
            s.provider === entry.provider &&
            (entry.scope === "google-ai-ultra"
              ? s.ompGoogleUltra === true
              : !(s.provider === "omp" && s.ompGoogleUltra === true)),
        );
        if (matchingSamples.length === 0) continue;

        for (const sample of matchingSamples) {
          if (sample.refreshSeq === undefined || !Number.isSafeInteger(sample.refreshSeq)) continue;
          const pending = this.thawPending.get(key);
          if (pending && sample.refreshSeq <= pending.firstRefreshSeq) continue;
          const verdict = evaluateCooldownThawCandidate({
            entry,
            sample,
            nowMs,
            thawBelowPct,
            weeklyCutoffPct,
            sessionCutoffPct,
            capabilities: options.getCapabilities?.(sample.provider, sample.accountKey),
            providerMeta: options.providerMeta,
          });
          if (!verdict.eligible) {
            if (verdict.resetPending && this.thawPending.delete(key)) pendingChanged = true;
            continue;
          }

          const sameAccount =
            pending?.accountKey === verdict.accountKey ||
            (pending?.accountKey === null && verdict.accountKey === null);
          if (
            pending &&
            sameAccount &&
            verdict.probeId !== pending.firstProbeId &&
            verdict.observedAtMs > pending.firstObservedAtMs &&
            verdict.observedAtMs - pending.firstObservedAtMs <= MAX_CONFIRMATION_SPAN_MS
          ) {
            this.entries.delete(key);
            this.thawPending.delete(key);
            mutated = true;
            thawed.push({
              provider: entry.provider,
              ...(entry.scope ? { scope: entry.scope } : {}),
              windowKind: verdict.windowKind,
              ...(entry.windowId ? { windowId: entry.windowId } : {}),
              ...(verdict.modelPool ? { modelPool: verdict.modelPool } : {}),
              accountKey: verdict.accountKey,
              observedAtMs: verdict.observedAtMs,
              reason: entry.reason,
            });
            break;
          }

          if (!pending || !sameAccount || verdict.observedAtMs - pending.firstObservedAtMs > MAX_CONFIRMATION_SPAN_MS) {
            pendingChanged = true;
            this.thawPending.set(key, {
              firstRefreshSeq: sample.refreshSeq,
              firstObservedAtMs: verdict.observedAtMs,
              firstProbeId: verdict.probeId,
              accountKey: verdict.accountKey,
            });
          }
        }
      }

      if (mutated || pendingChanged) await this.persist();
      if (mutated) {
        this.scheduleNextExpiry(nowMs);
        this.notify();
      }
      return thawed;
    });
  }

  private async setCooldownUnlocked(params: {
    scope?: "google-ai-ultra";
    provider: string;
    untilMs: number;
    reason: string;
    nowMs?: number;
    trigger?: ProviderCooldownEntry["trigger"];
    observedUsedPct?: number;
    windowKind?: CooldownWindowKind;
    windowId?: string;
    modelPool?: CooldownModelPool;
    resetsAt?: string;
  }): Promise<ProviderCooldownEntry | null> {
    const nowMs = params.nowMs ?? Date.now();
    await this.ensureLoaded(nowMs);
    if (!Number.isFinite(params.untilMs) || params.untilMs <= nowMs) {
      return null;
    }
    const entry: ProviderCooldownEntry = {
      ...(params.scope ? { scope: params.scope } : {}),
      provider: params.provider,
      untilIso: new Date(params.untilMs).toISOString(),
      reason: sanitizeCooldownReason(params.reason),
      setAt: new Date(nowMs).toISOString(),
      ...(params.trigger ? { trigger: params.trigger } : {}),
      ...(typeof params.observedUsedPct === "number" && Number.isFinite(params.observedUsedPct)
        ? { observedUsedPct: params.observedUsedPct }
        : {}),
      ...(params.windowKind ? { windowKind: params.windowKind } : {}),
      ...(params.windowId ? { windowId: params.windowId } : {}),
      ...(params.modelPool ? { modelPool: params.modelPool } : {}),
      ...(params.resetsAt ? { resetsAt: params.resetsAt } : {}),
    };
    const key = cooldownKey(entry);
    const existing = this.entries.get(key);
    if (existing) {
      const existingUntilMs = Date.parse(existing.untilIso);
      const existingActive = Number.isFinite(existingUntilMs) && existingUntilMs > nowMs;
      // Never allow a threshold entry to downgrade an active explicit rejection on the same key (H3).
      if (existingActive && existing.trigger === "explicit_error" && entry.trigger === "threshold") {
        return existing;
      }
    }
    this.entries.set(key, entry);
    this.thawPending.delete(key);
    await this.persist().catch(() => {});
    this.scheduleNextExpiry(nowMs);
    this.notify();
    return entry;
  }

  async setCooldown(params: {
    scope?: "google-ai-ultra";
    provider: string;
    untilMs: number;
    reason: string;
    nowMs?: number;
    trigger?: ProviderCooldownEntry["trigger"];
    observedUsedPct?: number;
    windowKind?: CooldownWindowKind;
    windowId?: string;
    modelPool?: CooldownModelPool;
    resetsAt?: string;
  }): Promise<ProviderCooldownEntry | null> {
    return this.runSerialized(() => this.setCooldownUnlocked(params));
  }

  private async clearCooldownUnlocked(
    provider: string,
    nowMs = Date.now(),
    scope?: ProviderCooldownEntry["scope"] | null,
    modelPool?: CooldownModelPool | null,
  ): Promise<boolean> {
    await this.ensureLoaded(nowMs);
    let existed = false;
    for (const [key, entry] of this.entries) {
      if (
        entry.provider === provider &&
        (scope === undefined || (entry.scope ?? null) === scope) &&
        (modelPool === undefined || (entry.modelPool ?? null) === modelPool)
      ) {
        this.entries.delete(key);
        this.thawPending.delete(key);
        existed = true;
      }
    }
    if (existed) {
      await this.persist().catch(() => {});
      this.scheduleNextExpiry(nowMs);
      this.notify();
    }
    return existed;
  }

  async clearCooldown(
    provider: string,
    nowMs = Date.now(),
    scope?: ProviderCooldownEntry["scope"] | null,
    modelPool?: CooldownModelPool | null,
  ): Promise<boolean> {
    return this.runSerialized(() => this.clearCooldownUnlocked(provider, nowMs, scope, modelPool));
  }
}
