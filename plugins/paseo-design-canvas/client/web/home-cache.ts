import { z } from "zod";
import { homeProjectSchema, type HomeProject } from "../../shared/rpc";

const WEB_HOME_CACHE_STORAGE_KEY = "paseo-design-canvas:home-cache:v1";
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;

const cachedHostSlotSchema = z.object({
  hostLabel: z.string(),
  savedAtMs: z.number().int().min(0),
  hasSyncRepos: z.boolean(),
  projects: z.array(homeProjectSchema),
});

const persistedHomeCacheSchema = z.object({
  version: z.literal(1),
  hosts: z.record(z.string(), cachedHostSlotSchema),
});

export interface CachedHostHomeEntry {
  readonly hostLabel: string;
  readonly savedAtMs: number;
  readonly hasSyncRepos: boolean;
  readonly projects: readonly HomeProject[];
}

export type PersistedHomeCache = Record<string, CachedHostHomeEntry>;

export interface HomeCacheStorageAdapter {
  readonly isAvailable: () => boolean;
  readonly read: (nowMs?: number) => PersistedHomeCache;
  readonly write: (entries: PersistedHomeCache) => void;
}

function getWebStorage(): Storage | null {
  if (typeof window === "undefined" || typeof localStorage === "undefined") return null;
  return localStorage;
}

export const webHomeCacheAdapter: HomeCacheStorageAdapter = {
  isAvailable: () => getWebStorage() !== null,
  read(nowMs = Date.now()): PersistedHomeCache {
    const storage = getWebStorage();
    if (!storage) return {};
    try {
      const raw = storage.getItem(WEB_HOME_CACHE_STORAGE_KEY);
      if (!raw) return {};
      const parsed = persistedHomeCacheSchema.safeParse(JSON.parse(raw));
      if (!parsed.success) return {};
      const valid: PersistedHomeCache = {};
      for (const [serverId, entry] of Object.entries(parsed.data.hosts)) {
        if (nowMs - entry.savedAtMs > CACHE_TTL_MS) continue;
        valid[serverId] = entry;
      }
      return valid;
    } catch {
      return {};
    }
  },
  write(entries: PersistedHomeCache): void {
    const storage = getWebStorage();
    if (!storage) return;
    try {
      const keys = Object.keys(entries);
      if (keys.length === 0) {
        storage.removeItem(WEB_HOME_CACHE_STORAGE_KEY);
        return;
      }
      storage.setItem(
        WEB_HOME_CACHE_STORAGE_KEY,
        JSON.stringify({ version: 1, hosts: entries }),
      );
    } catch {
      // Ignore private-mode / quota errors; in-memory store stays authoritative.
    }
  },
};
