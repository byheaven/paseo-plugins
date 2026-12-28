import { readFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { historyDir } from "./history";
import * as store from "./store";
import { contentOf } from "./version-content";
import type { PaseoApi } from "./workspace";

const AUTHORS_FILE = "authors.json";
/** Enough for every kept version, and for ones other computers and GitHub still have. */
const MAX_AUTHORS = 100;

/** What made a version: a chat's turn, or a sync with the code. */
const authorSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("chat"), agentId: z.string(), title: z.string().nullable() }),
  z.object({ kind: z.literal("sync") }),
]);
export type Author = z.infer<typeof authorSchema>;

/** Pairs of a version's look and what made it, oldest first. */
const authorsSchema = z.array(z.tuple([z.string(), authorSchema]));

export async function readAuthors(storageRoot: string, slug: string): Promise<Map<string, Author>> {
  try {
    const file = path.join(await historyDir(storageRoot, slug), AUTHORS_FILE);
    return new Map(authorsSchema.parse(JSON.parse(await readFile(file, "utf8"))));
  } catch {
    return new Map();
  }
}

/** Batch a long history without paging through an entire archive for a few older chats. */
export async function authorTitles(paseo: PaseoApi, agentIds: string[]) {
  const titles = new Map<string, string | null>();
  const width = 4;
  if (agentIds.length > width) {
    const recent = await paseo.agents.list({
      filter: { includeArchived: true },
      sort: [{ key: "updated_at", direction: "desc" }],
      page: { limit: 200 },
    }).catch(() => null);
    for (const { agent } of recent?.entries ?? []) titles.set(agent.id, agent.title ?? null);
  }
  const missing = agentIds.filter((id) => !titles.has(id));
  for (let i = 0; i < missing.length; i += width) {
    await Promise.all(missing.slice(i, i + width).map(async (id) => {
      const chat = await paseo.agents.ref(id).refresh().catch(() => null);
      titles.set(id, chat?.agent.title ?? null);
    }));
  }
  return titles;
}

/** Remembers what first made a design look this way. */
export function noteAuthor(storageRoot: string, slug: string, look: string, author: Author): Promise<void> {
  return store.withDesignLock(storageRoot, slug, async () => {
    const authors = await readAuthors(storageRoot, slug);
    if (authors.has(look)) return;
    const next = [...authors, [look, author] as const].slice(-MAX_AUTHORS);
    await store.writeFileAtomic(path.join(await historyDir(storageRoot, slug, { create: true }), AUTHORS_FILE), JSON.stringify(next));
  });
}

/** Remembers that a sync made the version it just installed; without it the version only lacks its label. */
export async function noteSync(storageRoot: string, slug: string, files: ReadonlyMap<string, Buffer>): Promise<void> {
  await noteAuthor(storageRoot, slug, contentOf(slug, files).look, { kind: "sync" }).catch((error: unknown) =>
    console.warn(`[design-canvas] Could not note what changed "${slug}":`, error),
  );
}

const READS_ONLY = new Set(["read", "search", "fetch"]);
const READING_TOOL = /design_(read|list|sync|publish_pr)$/;

/** The parts of an agent's turn that can have written to a design, as text to look for the design in. */
export async function writesOfTurn(paseo: PaseoApi, agentId: string, turnId: string | null): Promise<string[]> {
  if (!turnId) return [];
  const { entries } = await paseo.agents.ref(agentId).timeline.refetch({ direction: "tail", limit: 1, wholeTurns: true });
  return entries.flatMap(({ turnId: id, item }) => {
    if (id !== turnId || item.type !== "tool_call" || READS_ONLY.has(item.detail.type) || READING_TOOL.test(item.name)) return [];
    // What a command printed can name designs it never touched.
    return [JSON.stringify({ ...item.detail, output: undefined })];
  });
}

/** Whether one of those parts names the design: its folder, or the design a tool was called for. */
export function namesDesign(writes: readonly string[], slug: string): boolean {
  const named = new RegExp(`/${slug}(?![a-z0-9.-])|(?<![a-z0-9-])${slug}/|"${slug}\\\\?"`);
  return writes.some((text) => named.test(text));
}
