import { type FSWatcher, watch } from "node:fs";
import { mkdir, realpath } from "node:fs/promises";
import path from "node:path";
import { CANVAS_FILE, COMMENTS_FILE, slugSchema, storageKeySchema } from "../shared/design";
import type { CanvasEvent, DesignChange } from "../shared/events";
import type { DesignCanvasConfig } from "../shared/settings";
import { isOwnWrite } from "./own-writes";
import { listExternalStorageEntries, resolveExternalBase } from "./paths";
import * as store from "./store";
import { recoverInterruptedInstalls } from "./sync-bundle";
import { workingWorkspaces } from "./working-agents";

/** An agent saves several files in a row; they count as one change. */
const SETTLE_MS = 1_200;
/** How far back a client that just connected hears about changes. */
const RECENT_MS = 3 * 24 * 60 * 60_000;
/** Two workspaces this close together make it unclear which of them wrote a file. */
const OVERLAP_MS = 2 * 60 * 60_000;

type Listener = (event: CanvasEvent) => void;
const listeners = new Set<Listener>();

export function onCanvasEvent(listener: Listener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function emit(event: CanvasEvent): void {
  for (const listener of listeners) listener(event);
}

export function announceHomeChange(): void {
  emit({ type: "home" });
}

interface StoredDesign {
  storageRoot: string;
  /** Null for a design kept inside its workspace. */
  storageKey: string | null;
  slug: string;
}

async function describeChange({ storageRoot, storageKey, slug }: StoredDesign, workspaceId: string): Promise<DesignChange | null> {
  const canvas = await store.readCanvasFileStrict(storageRoot).catch(() => null);
  const use = canvas?.workspaces?.[workspaceId]?.designs[slug];
  const { manifest } = await store.readManifest(storageRoot, slug);
  if (!use?.changedAt || !manifest) return null;
  return {
    workspaceId,
    storageKey,
    slug,
    designId: manifest.designId ?? null,
    title: manifest.title,
    agentId: use.agentId ?? null,
    firstAt: use.firstAt,
    changedAt: use.changedAt,
  };
}

/** Tells every client that an agent used a design; only a change can open it. */
export async function announceDesignChange(
  use: StoredDesign & { workspaceId: string; changed: boolean },
): Promise<void> {
  if (use.changed) {
    const change = await describeChange(use, use.workspaceId).catch(() => null);
    if (change) emit({ type: "changed", change });
  }
  announceHomeChange();
}

/** Replaces what clients know, for example once a design is gone. */
export async function announceRecentChanges(config: DesignCanvasConfig): Promise<void> {
  emit({ type: "recent", changes: await recentChanges(config) });
}

export async function recentChanges(config: DesignCanvasConfig, now = Date.now()): Promise<DesignChange[]> {
  const out: DesignChange[] = [];
  for (const { storageRoot, key: storageKey } of await listExternalStorageEntries(config)) {
    const canvas = await store.readCanvasFileStrict(storageRoot).catch(() => null);
    for (const [workspaceId, use] of Object.entries(canvas?.workspaces ?? {})) {
      for (const [slug, design] of Object.entries(use.designs)) {
        if (!design.changedAt || now - design.changedAt > RECENT_MS) continue;
        const change = await describeChange({ storageRoot, storageKey, slug }, workspaceId);
        if (change) out.push(change);
      }
    }
  }
  return out.sort((a, b) => a.changedAt - b.changedAt);
}

/**
 * The workspace whose agent wrote a file, or null when that is unclear. Agents edit designs without calling
 * a tool, so this goes by who in the project is working right now, and by who worked on the design last.
 */
export async function workspaceBehindChange({ storageRoot, slug }: Pick<StoredDesign, "storageRoot" | "slug">): Promise<string | null> {
  const canvas = await store.readCanvasFileStrict(storageRoot);
  const directory = canvas?.projectRootPath ?? canvas?.workspaceRoot;
  const working = directory ? await workingWorkspaces(directory) : new Set<string>();
  const users = Object.entries(canvas?.workspaces ?? {})
    .flatMap(([workspaceId, use]) => {
      const at = use.designs[slug]?.lastAt;
      return at && (working.size === 0 || working.has(workspaceId)) ? [{ workspaceId, at }] : [];
    })
    .sort((a, b) => b.at - a.at);
  const [latest, previous] = users;
  if (latest) return previous && latest.at - previous.at < OVERLAP_MS ? null : latest.workspaceId;
  if (working.size > 0) return working.size === 1 ? [...working][0]! : null;
  return canvas?.scope === "project" ? null : (canvas?.workspaceId ?? null);
}

async function settle(design: StoredDesign): Promise<void> {
  const workspaceId = await workspaceBehindChange(design);
  if (workspaceId && (await store.readManifest(design.storageRoot, design.slug)).manifest) {
    await store.recordDesignUse(design.storageRoot, design.slug, { workspaceId, at: Date.now(), changed: true });
    await announceDesignChange({ ...design, workspaceId, changed: true });
  } else {
    announceHomeChange();
  }
}

/** Watches every storage folder for files that agents write themselves. */
export function watchDesigns(config: DesignCanvasConfig): () => void {
  const pending = new Map<string, ReturnType<typeof setTimeout>>();
  let watcher: FSWatcher | null = null;
  let stopped = false;

  void (async () => {
    const configured = resolveExternalBase(config);
    await mkdir(configured, { recursive: true });
    const base = await realpath(configured);
    if (stopped) return;
    for (const { storageRoot } of await listExternalStorageEntries(config)) {
      await recoverInterruptedInstalls(storageRoot).catch((error: unknown) =>
        console.warn("[design-canvas] Could not finish an interrupted install:", error),
      );
    }
    if (stopped) return;
    watcher = watch(base, { recursive: true, persistent: false }, (_event, name) => {
      const segments = name?.toString().split(path.sep) ?? [];
      const [key, slug, ...rest] = segments;
      if (!key || !storageKeySchema.safeParse(key).success) return;
      if (!slug || (slug === CANVAS_FILE && rest.length === 0)) {
        if (![base, configured].some((dir) => isOwnWrite(path.join(dir, ...segments)))) store.invalidateCanvasMembership();
        return;
      }
      if (!slugSchema.safeParse(slug).success) return;
      if (rest.some((segment) => segment.startsWith(".")) || rest.at(-1)?.endsWith(".tmp")) return;
      if (rest[0] === COMMENTS_FILE || [base, configured].some((dir) => isOwnWrite(path.join(dir, ...segments)))) return;
      const id = `${key}/${slug}`;
      clearTimeout(pending.get(id));
      pending.set(
        id,
        setTimeout(() => {
          pending.delete(id);
          void settle({ storageRoot: path.join(base, key), storageKey: key, slug }).catch(() => {});
        }, SETTLE_MS),
      );
    });
    watcher.on("error", (error) => console.warn("[design-canvas] Stopped watching designs:", error.message));
  })().catch((error: unknown) => console.warn("[design-canvas] Cannot watch designs:", String(error)));

  return () => {
    stopped = true;
    watcher?.close();
    for (const timer of pending.values()) clearTimeout(timer);
  };
}
