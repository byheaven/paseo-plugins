import assert from "node:assert/strict";

export async function verifyColdStartLoadRace<T>(options: {
  startLoad: () => Promise<void>;
  runWhileLoading: () => Promise<unknown>;
  readAfterLoad: () => Promise<T>;
  readAfterRestart: () => Promise<T>;
  expected: T;
}): Promise<void> {
  // Issue the mutation in the same turn as the first read, before any load continuation.
  await Promise.all([options.startLoad(), options.runWhileLoading()]);
  assert.deepEqual(await options.readAfterLoad(), options.expected, "state after concurrent startup");
  assert.deepEqual(await options.readAfterRestart(), options.expected, "state after restart");
}

export async function verifyMultiTickRefresh<Input, State>(
  steps: readonly (readonly [Input, State])[],
  refresh: (input: Input, index: number) => Promise<State>,
): Promise<void> {
  assert.ok(steps.length >= 2, "refresh needs at least two consecutive ticks");
  for (const [index, [input, expected]] of steps.entries()) {
    assert.deepEqual(await refresh(input, index), expected, `refresh tick ${index + 1}`);
  }
}

type DisposeScenario = {
  triggerDispose: () => void | Promise<void>;
} & (
  | {
      mode: "durable-flush";
      startWrites: () => readonly Promise<string>[];
      readFreshFromDisk: () => Promise<readonly string[]>;
    }
  | {
      mode: "cancellable-cache";
      startWrites: () => readonly Promise<void>[];
      readFreshFromDisk: () => Promise<string>;
    }
);

export async function verifyDisposeDurability(options: DisposeScenario): Promise<void> {
  const prior = options.mode === "cancellable-cache" ? await options.readFreshFromDisk() : undefined;
  const writes = options.startWrites();
  assert.ok(writes.length >= 2, "dispose needs at least two pending writes");
  const settled = Promise.allSettled<string | void>(writes);
  await options.triggerDispose();
  const results = await settled;
  if (options.mode === "cancellable-cache") {
    for (const result of results) {
      if (result.status === "rejected" && result.reason?.name !== "AbortError") throw result.reason;
    }
    assert.equal(await options.readFreshFromDisk(), prior, "cancelled writes changed the previous snapshot");
    return;
  }

  const saved = await options.readFreshFromDisk();
  for (const result of results) {
    if (result.status === "rejected") throw result.reason;
    const id = result.value;
    assert.ok(typeof id === "string" && id.length > 0, "a durable write must acknowledge a record ID");
    assert.ok(saved.includes(id), `missing acknowledged record after dispose: ${id}`);
  }
}

// A plugin can supply fast-check schedulers without requiring it in the shared test suite.
interface Scheduler {
  schedule<T>(task: Promise<T>, label: string): Promise<T>;
  waitFor<T>(scenario: Promise<T>): Promise<T>;
}

type RunOperation = <T>(label: string, work: () => T | Promise<T>) => Promise<T>;

export async function verifyAsyncInterleaving<T>(options: {
  schedulers: readonly Scheduler[];
  runScenario: (run: RunOperation) => Promise<T>;
  assertInvariant: (result: T, order: readonly string[]) => void | Promise<void>;
}): Promise<void> {
  const orders = new Set<string>();
  let operations: string[] | undefined;
  for (const scheduler of options.schedulers) {
    const order: string[] = [];
    let running = 0;
    let overlap = false;
    const run: RunOperation = async (label, work) => {
      // Gate the operation itself, not the result of work that already started.
      await scheduler.schedule(Promise.resolve(), label);
      order.push(label);
      if (++running > 1) overlap = true;
      try {
        return await work();
      } finally {
        running--;
      }
    };
    const result = await scheduler.waitFor(options.runScenario(run));
    assert.ok(overlap && running === 0, "schedule and await at least two concurrent operations");
    const labels = [...order].sort();
    operations ??= labels;
    assert.deepEqual(labels, operations, "compare orders of the same operations");
    await options.assertInvariant(result, order);
    orders.add(JSON.stringify(order));
  }
  assert.ok(orders.size >= 2, `expected two distinct operation orders, saw ${[...orders].join(", ")}`);
}

export async function verifyCrossHostBounds<Input, State>(options: {
  steps: readonly { name: string; update: Input; expected: State }[];
  otherHost: State;
  applyUpdate: (input: Input) => Promise<{ peer: State; other: State }>;
}): Promise<void> {
  assert.ok(options.steps.length >= 2, "cross-host checks need successive updates");
  for (const { name, update, expected } of options.steps) {
    const { peer, other } = await options.applyUpdate(update);
    assert.deepEqual(peer, expected, `${name}: updated host`);
    assert.deepEqual(other, options.otherHost, `${name}: unrelated host`);
  }
}
