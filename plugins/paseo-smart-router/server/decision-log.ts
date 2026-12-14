import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import { routeDecisionEntrySchema, type RouteDecisionEntry } from "../shared/route-metadata";
import { resolvePluginDataDir } from "./paths";

const MAX_DECISIONS = 100;

const decisionsFileSchema = z.object({
  version: z.literal(1),
  decisions: z.array(routeDecisionEntrySchema),
});

export class DecisionLogStore {
  private entries: RouteDecisionEntry[] = [];
  private loadPromise: Promise<void> | null = null;
  private queue: Promise<void> = Promise.resolve();
  private readonly filePath: string;

  constructor(filePath?: string) {
    this.filePath = filePath ?? join(resolvePluginDataDir(), "decisions.json");
  }

  private ensureLoaded(): Promise<void> {
    if (!this.loadPromise) {
      this.loadPromise = (async () => {
        try {
          const raw = await readFile(this.filePath, "utf8");
          const parsed = decisionsFileSchema.safeParse(JSON.parse(raw));
          if (parsed.success) {
            this.entries = parsed.data.decisions.slice(0, MAX_DECISIONS);
          }
        } catch {
          this.entries = [];
        }
      })();
    }
    return this.loadPromise;
  }

  async list(limit = 30): Promise<RouteDecisionEntry[]> {
    await this.queue;
    await this.ensureLoaded();
    return this.entries.slice(0, Math.max(1, Math.min(limit, MAX_DECISIONS)));
  }

  append(entry: Omit<RouteDecisionEntry, "id"> & { id?: string }): Promise<RouteDecisionEntry> {
    const record: RouteDecisionEntry = {
      ...entry,
      id: entry.id ?? randomUUID().slice(0, 12),
    };
    const next = this.queue.then(async () => {
      await this.ensureLoaded();
      this.entries = [record, ...this.entries].slice(0, MAX_DECISIONS);
      const snapshot = this.entries.slice();
      try {
        await mkdir(dirname(this.filePath), { recursive: true });
        const tmp = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
        const payload = JSON.stringify({ version: 1, decisions: snapshot }, null, 2);
        await writeFile(tmp, payload, "utf8");
        await rename(tmp, this.filePath);
      } catch {
      }
    });
    this.queue = next.catch(() => {});
    return next.then(() => record);
  }
}
