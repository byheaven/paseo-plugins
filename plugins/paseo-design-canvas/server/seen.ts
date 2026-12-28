import { createHash } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { resolvePaseoHome } from "./paths";
import * as store from "./store";

const seenFileSchema = z.object({
  /** Designs from before this moment count as seen, so the first look at Home is not all dots. */
  since: z.number(),
  seen: z.record(z.string(), z.number()),
});
type Seen = z.infer<typeof seenFileSchema>;

/** Kept out of home-catalog.json: that file syncs to GitHub, and older hosts refuse what they do not know. */
const fileOf = (paseoHome: string) => path.join(paseoHome, "design-canvas", "home-seen.json");
const MAX_SEEN = 2_000;

interface SeenDesign {
  designId: string | null;
  storageRoot: string;
  slug: string;
}

function keyOf({ designId, storageRoot, slug }: SeenDesign): string {
  return designId ?? createHash("sha1").update(`${storageRoot}\0${slug}`).digest("hex").slice(0, 16);
}

let queue: Promise<unknown> = Promise.resolve();

async function read(paseoHome: string): Promise<Seen | null> {
  const text = await readFile(fileOf(paseoHome), "utf8").catch(() => null);
  if (!text) return null;
  try {
    return seenFileSchema.parse(JSON.parse(text));
  } catch {
    return null;
  }
}

function change(paseoHome: string, now: () => number, update: (seen: Seen) => Seen): Promise<Seen> {
  const next = queue.then(async () => {
    const seen = update((await read(paseoHome)) ?? { since: now(), seen: {} });
    await mkdir(path.dirname(fileOf(paseoHome)), { recursive: true });
    await store.writeFileAtomic(fileOf(paseoHome), `${JSON.stringify(seen)}\n`);
    return seen;
  });
  queue = next.catch(() => {});
  return next;
}

export async function readSeen(paseoHome = resolvePaseoHome(), now = Date.now): Promise<Seen> {
  return (await read(paseoHome)) ?? change(paseoHome, now, (seen) => seen).catch(() => ({ since: now(), seen: {} }));
}

export function seenAt(seen: Seen, design: SeenDesign): number {
  return Math.max(seen.since, seen.seen[keyOf(design)] ?? 0);
}

export async function markSeen(design: SeenDesign, at: number, paseoHome = resolvePaseoHome()): Promise<void> {
  await change(paseoHome, () => at, ({ since, seen }) => {
    const entries = Object.entries({ ...seen, [keyOf(design)]: at }).sort((a, b) => b[1] - a[1]);
    const dropped = entries.slice(MAX_SEEN)[0]?.[1] ?? 0;
    return { since: Math.max(since, dropped), seen: Object.fromEntries(entries.slice(0, MAX_SEEN)) };
  });
}
