import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import {
  providerCooldownEntrySchema,
  type ProviderCooldownEntry,
} from "../shared/provider-family";
import { resolvePluginDataDir } from "./paths";

const cooldownFileSchema = z.object({
  version: z.literal(1),
  entries: z.array(providerCooldownEntrySchema),
});

export class CooldownStore {
  private readonly filePath: string;
  private loaded = false;
  private entries = new Map<string, ProviderCooldownEntry>();
  private readonly listeners = new Set<() => void>();

  constructor(filePath?: string) {
    this.filePath = filePath ?? join(resolvePluginDataDir(), "cooldowns.json");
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
    this.loaded = true;
    try {
      const raw = await readFile(this.filePath, "utf8");
      const parsed = cooldownFileSchema.safeParse(JSON.parse(raw));
      if (parsed.success) {
        for (const entry of parsed.data.entries) {
          this.entries.set(entry.provider, entry);
        }
        this.pruneExpired(nowMs);
      }
    } catch {
    }
  }

  private async persist(): Promise<void> {
    const payload = {
      version: 1 as const,
      entries: Array.from(this.entries.values()),
    };
    const dir = dirname(this.filePath);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const tmp = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    await writeFile(tmp, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
    await rename(tmp, this.filePath);
  }

  peekActive(nowMs = Date.now()): ProviderCooldownEntry[] {
    this.pruneExpired(nowMs);
    return Array.from(this.entries.values());
  }

  async listActive(nowMs = Date.now()): Promise<ProviderCooldownEntry[]> {
    await this.ensureLoaded(nowMs);
    const changed = this.pruneExpired(nowMs);
    if (changed) {
      void this.persist().catch(() => {});
    }
    return Array.from(this.entries.values());
  }

  async setCooldown(params: {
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
      provider: params.provider,
      untilIso: new Date(params.untilMs).toISOString(),
      reason: params.reason.slice(0, 240),
      setAt: new Date(nowMs).toISOString(),
    };
    this.entries.set(params.provider, entry);
    await this.persist().catch(() => {});
    this.notify();
    return entry;
  }

  async clearCooldown(provider: string, nowMs = Date.now()): Promise<boolean> {
    await this.ensureLoaded(nowMs);
    const existed = this.entries.delete(provider);
    if (existed) {
      await this.persist().catch(() => {});
      this.notify();
    }
    return existed;
  }
}
