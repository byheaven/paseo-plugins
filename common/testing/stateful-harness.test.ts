import assert from "node:assert/strict";
import test from "node:test";
import { verifyAsyncInterleaving, verifyDisposeDurability } from "./stateful-harness";

test("acknowledged writes cannot disappear when a durable store shuts down", async () => {
  await assert.rejects(verifyDisposeDurability({
    mode: "durable-flush",
    startWrites: () => [Promise.resolve("first"), Promise.resolve("second")],
    triggerDispose: () => {},
    readFreshFromDisk: async () => ["first"],
  }), /second/);
});

test("cancelling a cache write must leave its previous snapshot intact", async () => {
  let snapshot = "saved";
  await assert.rejects(verifyDisposeDurability({
    mode: "cancellable-cache",
    startWrites: () => [Promise.resolve(), Promise.resolve()],
    triggerDispose: () => { snapshot = "partial"; },
    readFreshFromDisk: async () => snapshot,
  }), /snapshot/);
});

test("repeating one execution order cannot satisfy the interleaving invariant", async () => {
  const fifo = {
    schedule: <T>(work: Promise<T>) => work,
    waitFor: <T>(work: Promise<T>) => work,
  };
  await assert.rejects(verifyAsyncInterleaving({
    schedulers: [fifo, fifo],
    runScenario: async (run) => Promise.all([run("a", () => 1), run("b", () => 2)]),
    assertInvariant: (values) => assert.deepEqual(values, [1, 2]),
  }), /distinct/);
});
