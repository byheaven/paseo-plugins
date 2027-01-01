import { recordStateHealth } from "./state-health";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import { routeDecisionEntrySchema, type RouteDecisionEntry } from "../shared/route-metadata";
import { resolvePluginDataDir } from "./paths";

const MAX_DECISIONS = 1000;

const decisionsEnvelopeSchema = z.object({
  version: z.literal(1),
  decisions: z.array(z.unknown()),
});

export class DecisionLogStore {
  private entries: RouteDecisionEntry[] = [];
  private loadPromise: Promise<void> | null = null;
  private queue: Promise<void> = Promise.resolve();
  private readonly filePath: string;
  private readonly onAppended?: (entry: RouteDecisionEntry) => void;

  constructor(
    filePath?: string,
    options?: { readonly onAppended?: (entry: RouteDecisionEntry) => void },
  ) {
    this.filePath = filePath ?? join(resolvePluginDataDir(), "decisions.json");
    this.onAppended = options?.onAppended;
  }

  private ensureLoaded(): Promise<void> {
    if (!this.loadPromise) {
      this.loadPromise = (async () => {
        try {
          const raw = await readFile(this.filePath, "utf8");
          const envelope = decisionsEnvelopeSchema.safeParse(JSON.parse(raw));
          if (envelope.success) {
            // Isolate individual malformed entries instead of discarding the entire log.
            const valid: RouteDecisionEntry[] = [];
            for (const item of envelope.data.decisions) {
              const parsedItem = routeDecisionEntrySchema.safeParse(item);
              if (parsedItem.success) {
                valid.push(parsedItem.data);
                if (valid.length >= MAX_DECISIONS) break;
              }
            }
            this.entries = valid;
          } else {
            throw envelope.error;
          }
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
            await recordStateHealth(this.filePath, "load", error);
          }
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

  append(entry: Omit<RouteDecisionEntry, "id"> & { id?: string }): Promise<RouteDecisionEntry | null> {
    const normalizedModel =
      typeof entry.model === "string" && entry.model.trim().length > 0
        ? entry.model.trim()
        : "(default)";
    const candidate: RouteDecisionEntry = {
      ...entry,
      model: normalizedModel,
      id: entry.id ?? randomUUID().slice(0, 12),
    };
    const validated = routeDecisionEntrySchema.safeParse(candidate);
    const next = this.queue.then(async () => {
      if (!validated.success) {
        await recordStateHealth(this.filePath, "validate", validated.error);
        return null;
      }
      const record = validated.data;
      await this.ensureLoaded();
      const snapshot = [record, ...this.entries].slice(0, MAX_DECISIONS);
      const tmp = this.filePath + "." + randomUUID() + ".tmp";
      try {
        await mkdir(dirname(this.filePath), { recursive: true });
        const payload = JSON.stringify({ version: 1, decisions: snapshot }, null, 2);
        await writeFile(tmp, payload, { mode: 0o600 });
        await rename(tmp, this.filePath);
        this.entries = snapshot;
        await recordStateHealth(this.filePath, "saved");
        try {
          this.onAppended?.(record);
        } catch {
          // Telemetry listener failures never invalidate a persisted decision log entry.
        }
        return record;
      } catch (error) {
        await rm(tmp, { force: true }).catch(() => {});
        await recordStateHealth(this.filePath, "write", error);
        return null;
      }
    });
    this.queue = next.then(() => undefined);
    return next;
  }
}
