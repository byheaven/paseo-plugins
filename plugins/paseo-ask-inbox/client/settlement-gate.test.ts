import assert from "node:assert/strict";
import { test } from "bun:test";
import { createSettlementGate } from "./settlement-gate";

test("switching across multiple items never drifts requiredGen ahead of the first check", () => {
  const gate = createSettlementGate();
  // Simulate selecting 5 items sequentially without triggering any settlement probe.
  for (let i = 0; i < 5; i += 1) {
    gate.resetForItem();
  }
  const gen = gate.beginCheck();
  assert.equal(gate.accepts("closed", gen), true);
  assert.equal(gate.accepts("open", gen), true);
});

test("marking an item departed rejects stale in-flight open/closed results but accepts the follow-up check", () => {
  const gate = createSettlementGate();
  gate.resetForItem();

  const preDepartureGen = gate.beginCheck();
  gate.markDeparted();

  assert.equal(gate.accepts("closed", preDepartureGen), false);
  assert.equal(gate.accepts("open", preDepartureGen), false);
  // Confirmed local/external reply or resolution still settles immediately.
  assert.equal(gate.accepts("replied", preDepartureGen), true);
  assert.equal(gate.accepts("resolved", preDepartureGen), true);

  const postDepartureGen = gate.beginCheck();
  assert.equal(gate.accepts("closed", postDepartureGen), true);
  assert.equal(gate.accepts("open", postDepartureGen), true);
});
