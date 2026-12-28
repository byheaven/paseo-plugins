import type { PluginClientContext, PluginSubscriptionHandle } from "@getpaseo/plugin/client";
import { canvasPresence } from "../shared/events";
import type { PanelPlacement } from "../shared/settings";

/** One live selection per host. The last observer leaving a workspace also drops its answer. */
export function createCanvasPresence(client: Pick<PluginClientContext, "subscribe">) {
  const listeners = new Map<string, Set<() => void>>();
  const active = new Map<string, PanelPlacement>();
  let stream: PluginSubscriptionHandle | undefined;
  let generation = 0;
  let pending = false;
  let disposed = false;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let retryMs = 1000;

  function reconcile() {
    pending = false;
    clearTimeout(retry);
    const run = ++generation;
    const previous = stream;
    stream = undefined;
    previous?.();
    if (disposed || !listeners.size) return;

    const reconnect = () => {
      if (disposed || run !== generation) return;
      ++generation;
      const failed = stream;
      stream = undefined;
      failed?.();
      retry = setTimeout(reconcile, retryMs);
      retryMs = Math.min(30000, retryMs * 2);
    };
    try {
      const current = client.subscribe(canvasPresence, { workspaceIds: [...listeners.keys()] }, (snapshot) => {
        if (disposed || run !== generation || pending) return;
        retryMs = 1000;
        const ids = new Set(snapshot.active);
        for (const [id, observers] of listeners) {
          const value = ids.has(id) ? snapshot.placement : undefined;
          if (active.get(id) === value) continue;
          if (value) active.set(id, value);
          else active.delete(id);
          for (const notify of observers) notify();
        }
      }, { onClosed: reconnect });
      void current.ready.catch(reconnect);
      if (run !== generation || disposed) current();
      else stream = current;
    } catch {
      reconnect();
    }
  }

  function schedule() {
    if (pending || disposed) return;
    pending = true;
    void Promise.resolve().then(reconcile);
  }

  return {
    get: (id: string) => active.get(id),
    watch(id: string, notify: () => void) {
      if (disposed) return () => {};
      const observers = listeners.get(id) ?? new Set();
      if (!listeners.has(id)) {
        listeners.set(id, observers);
        schedule();
      }
      observers.add(notify);
      return () => {
        if (!observers.delete(notify) || observers.size) return;
        listeners.delete(id);
        active.delete(id);
        schedule();
      };
    },
    dispose() {
      disposed = true;
      clearTimeout(retry);
      stream?.();
      listeners.clear();
      active.clear();
    },
  };
}
