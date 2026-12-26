import { z } from "zod";
import { homeProjectSchema } from "../shared/rpc";
import type { DeviceStorage } from "./device-storage";

const HOSTS_KEY = "home-hosts:v2";
const hostKey = (serverId: string) => `home:v2:${serverId}`;
/** A computer that has not been seen for this long no longer keeps its cards. */
const KEEP_MS = 30 * 24 * 60 * 60_000;

const cachedHostSchema = z.object({
  hostLabel: z.string(),
  savedAtMs: z.number(),
  hasSyncRepos: z.boolean(),
  projects: z.array(homeProjectSchema),
});
export type CachedHostHome = z.infer<typeof cachedHostSchema>;

function parse<T>(schema: z.ZodType<T>, text: string | null): T | null {
  if (!text) return null;
  try {
    return schema.safeParse(JSON.parse(text)).data ?? null;
  } catch {
    return null;
  }
}

/** The list each computer reported last, one entry per computer so that saving one never touches another. */
export interface HomeCache {
  read(now?: number): Map<string, CachedHostHome>;
  save(serverId: string, home: CachedHostHome): void;
}

export function createHomeCache(storage: DeviceStorage): HomeCache {
  const readHosts = () => parse(z.array(z.string()), storage.read(HOSTS_KEY)) ?? [];
  return {
    read(now = Date.now()) {
      const homes = new Map<string, CachedHostHome>();
      for (const serverId of readHosts()) {
        const home = parse(cachedHostSchema, storage.read(hostKey(serverId)));
        if (home && now - home.savedAtMs <= KEEP_MS) homes.set(serverId, home);
      }
      return homes;
    },
    save(serverId, home) {
      storage.write(hostKey(serverId), JSON.stringify(home));
      const hosts = readHosts();
      if (!hosts.includes(serverId)) storage.write(HOSTS_KEY, JSON.stringify([...hosts, serverId]));
    },
  };
}
