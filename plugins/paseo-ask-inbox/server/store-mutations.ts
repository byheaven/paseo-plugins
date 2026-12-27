/** A cold read can quarantine a file. Drain it along with mutations that have not queued a write yet. */
export class StoreMutations {
  private readonly pending = new Set<Promise<unknown>>();
  private closed = false;

  wrap<Args extends unknown[], T>(work: (...args: Args) => Promise<T>) {
    return (...args: Args) => this.run(() => work(...args));
  }

  // An old hook can finish after shutdown. Its cleanup must not fail an already completed action.
  wrapCleanup<Args extends unknown[]>(work: (...args: Args) => Promise<void>) {
    return (...args: Args) => this.closed ? Promise.resolve() : this.run(() => work(...args));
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
