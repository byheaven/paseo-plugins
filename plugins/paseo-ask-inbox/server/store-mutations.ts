/** Shutdown must include mutations still reading their inputs, before any disk write is queued. */
export class StoreMutations {
  private readonly pending = new Set<Promise<unknown>>();
  private closed = false;

  wrap<Args extends unknown[], T>(work: (...args: Args) => Promise<T>) {
    return (...args: Args) => this.run(() => work(...args));
  }

  async run<T>(work: () => Promise<T>): Promise<T> {
    if (this.closed) throw new Error("Store is closing. Retry on the replacement worker.");
    const task = work();
    this.pending.add(task);
    try {
      return await task;
    } finally {
      this.pending.delete(task);
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    await Promise.allSettled(this.pending);
  }
}
