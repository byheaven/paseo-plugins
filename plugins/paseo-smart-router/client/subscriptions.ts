interface ReleasableSubscription {
  readonly ready: Promise<unknown>;
  release(): Promise<void>;
}

const MAX_BACKOFF_MS = 10_000;

/**
 * Keeps one daemon subscription open for the plugin's lifetime. When the daemon closes it or the
 * first handshake fails, it reopens with exponential backoff capped at 10 s; any delivered event
 * resets the backoff.
 */
export function subscribeWithReconnect<T>(
  start: (onEvent: (event: T) => void, onClosed: () => void) => ReleasableSubscription,
  onEvent: (event: T) => void,
): () => void {
  let disposed = false;
  let active: ReleasableSubscription | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let attempt = 0;
  let generation = 0;

  const releaseHandle = (handle: ReleasableSubscription) => {
    try {
      void Promise.resolve(handle.release()).catch(() => {});
    } catch {
    }
  };

  const releaseActive = () => {
    if (!active) return;
    const stale = active;
    active = null;
    releaseHandle(stale);
  };

  const schedule = () => {
    if (disposed || retryTimer !== null) return;
    const delay = Math.min(MAX_BACKOFF_MS, 1_000 * 2 ** Math.min(attempt, 4));
    attempt += 1;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      open();
    }, delay);
  };

  const onDrop = (id: number) => {
    if (id !== generation || disposed) return;
    generation += 1;
    releaseActive();
    schedule();
  };

  const open = () => {
    if (disposed) return;
    const id = ++generation;
    let droppedSync = false;
    let dropped = false;
    let subscription: ReleasableSubscription;
    try {
      subscription = start(
        (event) => {
          if (id !== generation || disposed || dropped) return;
          attempt = 0;
          onEvent(event);
        },
        () => {
          if (id !== generation || disposed || dropped) return;
          dropped = true;
          if (!active) {
            droppedSync = true;
            return;
          }
          onDrop(id);
        },
      );
    } catch {
      if (id === generation && !disposed) {
        generation += 1;
        schedule();
      }
      return;
    }

    if (disposed || id !== generation || droppedSync) {
      // Absorb any handshake rejection on a handle that closed synchronously before returning.
      void Promise.resolve(subscription.ready).catch(() => {});
      releaseHandle(subscription);
      if (!disposed && id === generation && droppedSync) {
        generation += 1;
        schedule();
      }
      return;
    }

    active = subscription;
    void Promise.resolve(subscription.ready).catch(() => onDrop(id));
  };

  open();

  return () => {
    disposed = true;
    generation += 1;
    if (retryTimer !== null) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    releaseActive();
  };
}
