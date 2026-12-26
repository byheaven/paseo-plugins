import type { PluginClientContext } from "@getpaseo/plugin/client";
import { z } from "zod";
import { canvasEvents, type DesignChange } from "../shared/events";
import type { DeviceStorage } from "./device-storage";

const SHOWN_KEY = "shown:v1";
const MAX_SHOWN = 500;
const NO_CHANGES: readonly DesignChange[] = [];

type DesignInWorkspace = Pick<DesignChange, "workspaceId" | "slug">;

/** What agents did to designs lately on one computer, and which of it this device has already shown. */
export interface DesignActivity {
  subscribe(listener: () => void): () => void;
  /** Newest first. The same array until something in the workspace changes. */
  changesIn(workspaceId: string): readonly DesignChange[];
  /** When this device last showed a design next to a workspace, or null when it never did. */
  shownAt(design: DesignInWorkspace): number | null;
  markShown(design: DesignInWorkspace, at: number): void;
  stop(): void;
}

const keyOf = ({ workspaceId, slug }: DesignInWorkspace) => `${workspaceId}/${slug}`;

export function followDesignActivity(
  client: Pick<PluginClientContext, "subscribe">,
  storage: DeviceStorage,
  onHomeChange: () => void,
): DesignActivity {
  const listeners = new Set<() => void>();
  let byWorkspace = new Map<string, readonly DesignChange[]>();

  const notify = () => {
    for (const listener of listeners) listener();
  };
  const add = (map: Map<string, readonly DesignChange[]>, change: DesignChange) => {
    const others = (map.get(change.workspaceId) ?? []).filter(({ slug }) => slug !== change.slug);
    map.set(
      change.workspaceId,
      [change, ...others].sort((a, b) => b.changedAt - a.changedAt),
    );
  };
  const readShown = (): Record<string, number> => {
    try {
      return z.record(z.string(), z.number()).parse(JSON.parse(storage.read(SHOWN_KEY) ?? "{}"));
    } catch {
      return {};
    }
  };

  const subscription = client.subscribe(canvasEvents, {}, (event) => {
    if (event.type === "home") {
      onHomeChange();
      return;
    }
    const next = new Map(event.type === "recent" ? [] : byWorkspace);
    for (const change of event.type === "recent" ? event.changes : [event.change]) add(next, change);
    byWorkspace = next;
    notify();
  });
  subscription.ready.catch((error: unknown) => console.warn("[design-canvas] No live design updates:", error));

  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    changesIn: (workspaceId) => byWorkspace.get(workspaceId) ?? NO_CHANGES,
    shownAt: (design) => readShown()[keyOf(design)] ?? null,
    markShown(design, at) {
      const shown = readShown();
      if ((shown[keyOf(design)] ?? 0) >= at) return;
      const latest = Object.entries({ ...shown, [keyOf(design)]: at })
        .sort(([, a], [, b]) => b - a)
        .slice(0, MAX_SHOWN);
      storage.write(SHOWN_KEY, JSON.stringify(Object.fromEntries(latest)));
      notify();
    },
    stop: subscription,
  };
}
