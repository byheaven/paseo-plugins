import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import { z } from "zod";

const healthSchema = z.object({
  corruptedFiles: z.array(z.string()),
  writeErrors: z.array(z.string()),
  updatedAt: z.string(),
});

const updates = new Map<string, Promise<void>>();

export interface StateHealthEvent {
  readonly markerPath: string;
  readonly file: string;
  readonly operation: "load" | "validate" | "write" | "saved";
  readonly error?: unknown;
}

type StateHealthListener = (event: StateHealthEvent) => void;
const listeners = new Set<StateHealthListener>();

export function registerStateHealthListener(listener: StateHealthListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function recordStateHealth(
  path: string,
  operation: "load" | "validate" | "write" | "saved",
  error?: unknown,
): Promise<void> {
  const file = basename(path);
  const marker = resolve(dirname(path), "state-health.json");
  if (operation !== "saved") {
    console.error("[smart-router] State failure. Check file format and directory permissions.", {
      file, operation, error: (error as NodeJS.ErrnoException)?.code ?? (error as Error)?.name,
      ...(error instanceof z.ZodError
        ? { issues: error.issues.map(({ path, code }) => ({ field: path[0], code })) }
        : {}),
    });
  }
  // The three stores have independent write queues but share one health file.
  const next = (updates.get(marker) ?? Promise.resolve()).then(async () => {
    let health: z.output<typeof healthSchema>;
    try {
      health = healthSchema.parse(JSON.parse(await readFile(marker, "utf8")));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      health = { corruptedFiles: [], writeErrors: [], updatedAt: "" };
    }
    if (operation === "saved") {
      if (!health.corruptedFiles.includes(file) && !health.writeErrors.includes(file)) return;
      health.corruptedFiles = health.corruptedFiles.filter((name) => name !== file);
      health.writeErrors = health.writeErrors.filter((name) => name !== file);
    } else {
      const names = operation === "load" ? health.corruptedFiles : health.writeErrors;
      if (names.includes(file)) return;
      names.push(file);
    }
    health.updatedAt = new Date().toISOString();
    const tmp = marker + "." + randomUUID() + ".tmp";
    await mkdir(dirname(marker), { recursive: true, mode: 0o700 });
    try {
      await writeFile(tmp, JSON.stringify(health) + "\n", { mode: 0o600 });
      await rename(tmp, marker);
    } finally {
      await rm(tmp, { force: true });
    }
  }).catch((err) => {
    console.error("[smart-router] Cannot update state-health.json. Check format and permissions.", {
      file, error: err.code ?? err.name,
    });
  }).finally(() => {
    if (updates.get(marker) === next) updates.delete(marker);
  });
  updates.set(marker, next);
  for (const listener of listeners) {
    try {
      listener({ markerPath: marker, file, operation, error });
    } catch {
      // Never let telemetry listeners affect state-health persistence.
    }
  }
  return next;
}
