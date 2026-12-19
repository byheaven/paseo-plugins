import { ultraMonthlyWindow } from "../shared/omp-quota";
import type { NormalizedUsageReport } from "../shared/usage-types";
import { randomBytes } from "node:crypto";
import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import {
  providerCooldownEntrySchema,
  sanitizeCooldownReason,
  type ProviderCooldownEntry,
} from "../shared/provider-family";
import { resolvePluginDataDir } from "./paths";

const cooldownFileSchema = z.object({
  version: z.literal(1),
  entries: z.array(providerCooldownEntrySchema),
});

function cooldownKey({ provider, scope }: Pick<ProviderCooldownEntry, "provider" | "scope">) {
  return scope ? provider + "/" + scope : provider;
}

export class CooldownStore {
  private readonly filePath: string;
  private loaded = false;
  private loadPromise: Promise<void> | null = null;
  private entries = new Map<string, ProviderCooldownEntry>();
  private readonly listeners = new Set<() => void>();
  private nextExpiryTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;
  private writes = Promise.resolve();

  constructor(filePath?: string) {
    this.filePath = filePath ?? join(resolvePluginDataDir(), "cooldowns.json");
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
    for (const [provider, entry] of this.entries) {
      const untilMs = Date.parse(entry.untilIso);
      if (!Number.isFinite(untilMs) || untilMs <= nowMs) {
        this.entries.delete(provider);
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
    const payload = {
      version: 1 as const,
      entries: Array.from(this.entries.values()),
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
    reports: readonly NormalizedUsageReport[], nowMs: number, monthlyError = false,
  ): Promise<void> {
    const window = ultraMonthlyWindow(reports, nowMs);
    if (!monthlyError && !window?.exhausted) return;
    await this.ensureLoaded(nowMs);
    const current = this.entries.get("omp/google-ai-ultra");
    if (current && Date.parse(current.untilIso) > nowMs &&
        (!window?.reset || Date.parse(current.untilIso) === window.reset)) {
      return this.writes;
    }
    await this.setCooldown({
      provider: "omp", scope: "google-ai-ultra", nowMs,
      untilMs: window?.reset ?? nowMs + 6 * 3_600_000,
      reason: "Google AI Ultra 月度额度达限",
    });
  }

  async setCooldown(params: {
    scope?: "google-ai-ultra";
    provider: string;
    untilMs: number;
    reason: string;
    nowMs?: number;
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
    };
    this.entries.set(cooldownKey(entry), entry);
    await this.persist().catch(() => {});
    this.scheduleNextExpiry(nowMs);
    this.notify();
    return entry;
  }

  async clearCooldown(provider: string, nowMs = Date.now(), scope?: ProviderCooldownEntry["scope"] | null): Promise<boolean> {
    await this.ensureLoaded(nowMs);
    let existed = false;
    for (const [key, entry] of this.entries) {
      if (entry.provider === provider && (scope === undefined || (entry.scope ?? null) === scope)) {
        this.entries.delete(key);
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
}
