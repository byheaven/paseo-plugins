import type { PluginClientContext } from "@getpaseo/plugin/client";
import { z } from "zod";
import { canvasEvents, type DesignChange } from "../shared/events";
import type { DeviceStorage } from "./device-storage";

const SHOWN_KEY = "shown:v2";
const MAX_SHOWN = 500;
const NO_CHANGES: readonly DesignChange[] = [];

type DesignInWorkspace = Pick<DesignChange, "workspaceId" | "slug" | "designId">;

const shownSchema = z.record(z.string(), z.object({ at: z.number(), designId: z.string().nullable() }));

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
  const readShown = (): z.infer<typeof shownSchema> => {
    try {
      return shownSchema.parse(JSON.parse(storage.read(SHOWN_KEY) ?? "{}"));
    } catch {
      return {};
    }
  };

  /** A new design can take the name of a deleted one, and has not been shown just because that one was. */
  const shownAt = (design: DesignInWorkspace): number | null => {
    const shown = readShown()[keyOf(design)];
    return shown && shown.designId === design.designId ? shown.at : null;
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
    shownAt,
    markShown(design, at) {
      if ((shownAt(design) ?? 0) >= at) return;
      const latest = Object.entries({ ...readShown(), [keyOf(design)]: { at, designId: design.designId } })
        .sort(([, a], [, b]) => b.at - a.at)
        .slice(0, MAX_SHOWN);
      storage.write(SHOWN_KEY, JSON.stringify(Object.fromEntries(latest)));
      notify();
    },
    stop: subscription,
  };
}
