import { createHash, randomUUID } from "node:crypto";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { RsiAlertEmitter } from "./rsi-alert-emitter";

export const PROVIDER_AUTH_HEALTH_FILENAME = "provider-auth-health.json";

export type ProviderHealthFamily = "openai" | "anthropic" | "google" | "deepseek" | "other";

export type ProviderHealthStatus =
  | "ok"
  | "auth_failed"
  | "low_balance"
  | "disabled"
  | "paused"
  | "manual_not_fetched"
  | "unknown";

export type ProviderAuthProblemKind = "rejected" | "expired" | "unauthenticated";

export interface ProviderAuthObservation {
  /** Raw provider/source identifier; hashed immediately into an opaque slot key before storage or alerting. */
  readonly slotKey: string;
  readonly family: ProviderHealthFamily;
  readonly status: ProviderHealthStatus;
  readonly problemKind: ProviderAuthProblemKind | null;
  readonly lowBalance: boolean;
  /** True ONLY when backed by a real non-deferred fetch completion (prevents cached re-read double counting). */
  readonly fresh: boolean;
  readonly observedAtIso: string;
}

export interface SanitizedProviderHealthEntry {
  readonly family: ProviderHealthFamily;
  readonly status: ProviderHealthStatus;
  readonly problemKind: ProviderAuthProblemKind | null;
  readonly lowBalance: boolean;
  readonly observedAt: string;
  readonly lastSuccessAt: string | null;
}

export interface SanitizedProviderHealthSnapshot {
  readonly schema: 1;
  readonly updatedAt: string;
  readonly providers: Record<string, SanitizedProviderHealthEntry>;
}

export interface ProviderAuthHealthTrackerOptions {
  readonly dataDir: string;
  readonly rsiAlerts: Pick<RsiAlertEmitter, "recordControlPlaneFailure" | "recordControlPlaneSuccess">;
  readonly isPaused?: (slotKey: string) => boolean;
  readonly now?: () => number;
}

const WRITE_CHAINS = new Map<string, Promise<unknown>>();
const LATEST_OWNER = new Map<string, symbol>();

export function opaqueProviderSlotKey(rawSlotKey: string): string {
  const digest = createHash("sha256").update(rawSlotKey.trim().toLowerCase()).digest("hex").slice(0, 12);
  return `slot_${digest}`;
}

/**
 * Tracks sanitized provider authentication & balance health across live refresh completions.
 * - Writes an atomic 0600 disk snapshot (`provider-auth-health.json`) with closed enums and opaque slot keys
 *   so external RSI probes never need to trigger live `paseo usage ls` fetches.
 * - Emits Speed 2 `provider_auth_failed` alerts ONLY on fresh non-deferred refresh failures for enabled,
 *   non-paused providers, and resets streaks ONLY on fresh `ok` confirmations.
 */
export class ProviderAuthHealthTracker {
  private readonly filePath: string;
  private readonly rsiAlerts: Pick<RsiAlertEmitter, "recordControlPlaneFailure" | "recordControlPlaneSuccess">;
  private readonly isPaused: (slotKey: string) => boolean;
  private readonly now: () => number;
  private readonly owner = Symbol("provider-auth-health");
  private readonly entries = new Map<string, SanitizedProviderHealthEntry>();
  private disposed = false;

  constructor(options: ProviderAuthHealthTrackerOptions) {
    this.filePath = resolve(join(options.dataDir, PROVIDER_AUTH_HEALTH_FILENAME));
    this.rsiAlerts = options.rsiAlerts;
    this.isPaused = options.isPaused ?? (() => false);
    this.now = options.now ?? (() => Date.now());
    LATEST_OWNER.set(this.filePath, this.owner);
  }

  get snapshotPath(): string {
    return this.filePath;
  }

  peekSnapshot(): SanitizedProviderHealthSnapshot {
    const providers: Record<string, SanitizedProviderHealthEntry> = {};
    for (const [k, v] of Array.from(this.entries.entries()).sort(([a], [b]) => a.localeCompare(b))) {
      providers[k] = v;
    }
    return {
      schema: 1,
      updatedAt: new Date(this.now()).toISOString(),
      providers,
    };
  }

  async observe(
    observations: readonly ProviderAuthObservation[],
    refreshBatchId: string,
  ): Promise<void> {
    if (this.disposed || observations.length === 0) return;
    const safeBatch = refreshBatchId.replace(/[^A-Za-z0-9._:-]+/g, "_").slice(0, 48) || "batch";
    let changed = false;

    for (const obs of observations) {
      if (this.disposed) return;
      const opaqueKey = opaqueProviderSlotKey(obs.slotKey);
      const paused = this.isPaused(obs.slotKey);
      const effectiveStatus: ProviderHealthStatus = paused ? "paused" : obs.status;
      // Deferred/cached auth failures must NEVER overwrite the disk snapshot or increment streaks.
      if (!obs.fresh && effectiveStatus === "auth_failed") {
        continue;
      }
      const effectiveProblem: ProviderAuthProblemKind | null =
        effectiveStatus === "auth_failed" ? (obs.problemKind ?? "unauthenticated") : null;
      const effectiveLowBalance = effectiveStatus === "low_balance" || (!paused && obs.lowBalance);
      const prev = this.entries.get(opaqueKey);
      const nextEntry: SanitizedProviderHealthEntry = {
        family: obs.family,
        status: effectiveStatus,
        problemKind: effectiveProblem,
        lowBalance: effectiveLowBalance,
        observedAt: obs.observedAtIso,
        lastSuccessAt:
          effectiveStatus === "ok" && obs.fresh
            ? obs.observedAtIso
            : (prev?.lastSuccessAt ?? (effectiveStatus === "ok" ? obs.observedAtIso : null)),
      };
      if (
        !prev ||
        prev.family !== nextEntry.family ||
        prev.status !== nextEntry.status ||
        prev.problemKind !== nextEntry.problemKind ||
        prev.lowBalance !== nextEntry.lowBalance ||
        prev.observedAt !== nextEntry.observedAt ||
        prev.lastSuccessAt !== nextEntry.lastSuccessAt
      ) {
        changed = true;
      }
      this.entries.set(opaqueKey, nextEntry);

      // Speed 2 alert lifecycle: ONLY fresh, non-deferred, enabled, non-paused observations drive alerts.
      // Deduplicate strictly by real upstream fetch completion timestamp (obs.observedAtIso) rather than
      // local cache refreshSeq, and isolate half-streaks per plugin instance across hot reloads.
      if (!obs.fresh || paused || effectiveStatus === "disabled" || effectiveStatus === "manual_not_fetched") {
        continue;
      }
      if (effectiveStatus === "auth_failed") {
        const obsIdentity = obs.observedAtIso.trim() || safeBatch;
        const obsDigest = createHash("sha256")
          .update(`${opaqueKey}:${obsIdentity}`)
          .digest("hex")
          .slice(0, 12);
        await this.rsiAlerts
          .recordControlPlaneFailure({
            code: "provider_auth_failed",
            attemptId: `auth:${opaqueKey}:${obsDigest}`,
            domainKey: opaqueKey,
            detailCode: effectiveProblem ?? "unauthenticated",
            instanceScopedStreak: true,
          })
          .catch(() => {});
      } else if (effectiveStatus === "ok") {
        await this.rsiAlerts.recordControlPlaneSuccess("provider_auth_failed", opaqueKey).catch(() => {});
      }
    }

    if (changed || this.entries.size > 0) {
      await this.persist().catch(() => {});
    }
  }

  private persist(): Promise<void> {
    const owner = this.owner;
    const prev = WRITE_CHAINS.get(this.filePath) ?? Promise.resolve();
    const next = prev.then(
      async () => {
        if (this.disposed || LATEST_OWNER.get(this.filePath) !== owner) return;
        const snapshot = this.peekSnapshot();
        await mkdir(dirname(this.filePath), { recursive: true, mode: 0o700 });
        const tmp = `${this.filePath}.${randomUUID()}.tmp`;
        try {
          await writeFile(tmp, JSON.stringify(snapshot, null, 2) + "\n", { mode: 0o600 });
          await rename(tmp, this.filePath);
        } finally {
          await rm(tmp, { force: true }).catch(() => {});
        }
      },
      async () => {},
    );
    const settled = next.then(
      () => undefined,
      () => undefined,
    );
    WRITE_CHAINS.set(this.filePath, settled);
    void settled.finally(() => {
      if (WRITE_CHAINS.get(this.filePath) === settled) {
        WRITE_CHAINS.delete(this.filePath);
      }
    });
    return next;
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    const pending = WRITE_CHAINS.get(this.filePath);
    if (pending) {
      await pending.catch(() => {});
    }
  }
}
