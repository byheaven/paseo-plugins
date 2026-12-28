import { z } from "zod";
import type { DeviceStorage } from "./device-storage";

const INDEX_KEY = "covers:v1";
const coverKey = (id: string) => `cover:v1:${id}`;
/** In characters. Phones keep these among the app's preferences, which are not made for much more. */
const BUDGET = 1_500_000;
const LARGEST = 150_000;

/** A picture and how wide the page on it is, where that is known. */
export interface KeptCover {
  dataUrl: string;
  pageWidth: number | null;
}

const indexSchema = z.array(
  z.object({ id: z.string(), token: z.string(), size: z.number(), pageWidth: z.number().nullable() }),
);

/** Small pictures of designs, for when no computer that has them can be reached. The oldest ones make room. */
export interface OfflineCovers {
  read(id: string): KeptCover | null;
  has(id: string, token: string): boolean;
  save(id: string, token: string, cover: KeptCover): void;
}

export function createOfflineCovers(storage: DeviceStorage, budget = BUDGET): OfflineCovers {
  const readIndex = (): z.infer<typeof indexSchema> => {
    try {
      return indexSchema.parse(JSON.parse(storage.read(INDEX_KEY) ?? "[]"));
    } catch {
      return [];
    }
  };
  return {
    read(id) {
      const dataUrl = storage.read(coverKey(id));
      return dataUrl ? { dataUrl, pageWidth: readIndex().find((entry) => entry.id === id)?.pageWidth ?? null } : null;
    },
    has: (id, token) => readIndex().some((entry) => entry.id === id && entry.token === token),
    save(id, token, { dataUrl, pageWidth }) {
      if (dataUrl.length > LARGEST) return;
      const entries = [...readIndex().filter((entry) => entry.id !== id), { id, token, size: dataUrl.length, pageWidth }];
      let total = entries.reduce((sum, { size }) => sum + size, 0);
      while (total > budget) {
        const oldest = entries.shift()!;
        total -= oldest.size;
        storage.write(coverKey(oldest.id), "");
      }
      storage.write(coverKey(id), dataUrl);
      storage.write(INDEX_KEY, JSON.stringify(entries));
    },
  };
}
