import assert from "node:assert/strict";
import test from "node:test";
import { QueryClient } from "@tanstack/react-query";
import { idleCompactSettings } from "../shared/config";
import { buildHostDashboard } from "../server/dashboard";
import { dashboardQuery, dashboardIssue, popoverStatusQueryKey } from "./dashboard-query";

test("a cold but responsive host retries, while a later disconnect retains data and signals failure", async () => {
  const client = new QueryClient();
  const nowMs = Date.now();
  const ready = buildHostDashboard({
    nowMs, range: "7d", turns: [], config: idleCompactSettings.schema.parse({}),
    ledger: { version: 1, startedAtMs: nowMs, records: [] },
  });
  let attempt = 0;
  const query = dashboardQuery({
    hostId: "home",
    fetchDashboard: async () => {
      if (++attempt === 1) return { pending: true };
      if (attempt === 2) return ready;
      throw new Error("offline");
    },
  }, "7d");
  try {
    const options = { ...query, retryDelay: 1 };
    assert.deepEqual(await client.fetchQuery(options), ready);
    await assert.rejects(client.fetchQuery(options), /offline/);
    assert.equal(attempt, 3);
    const state = client.getQueryState(query.queryKey)!;
    assert.equal(state.data, ready);
    assert.equal(dashboardIssue(state.data, state.error), "failed");
    assert.equal(dashboardIssue({ ...ready, refreshState: "refreshing" }, null), null);
    assert.equal(dashboardIssue({ ...ready, refreshState: "failed" }, null), "failed");
  } finally {
    client.clear();
  }
});

test("an unresponsive host times out once and preserves its last snapshot", async () => {
  const client = new QueryClient();
  const nowMs = Date.now();
  const ready = buildHostDashboard({
    nowMs, range: "30d", turns: [], config: idleCompactSettings.schema.parse({}),
    ledger: { version: 1, startedAtMs: nowMs, records: [] },
  });
  let requests = 0;
  const query = dashboardQuery({
    hostId: "silent",
    fetchDashboard: () => {
      requests++;
      return new Promise(() => {});
    },
  }, "30d", 10);
  client.setQueryData(query.queryKey, ready);
  try {
    await assert.rejects(client.fetchQuery({ ...query, retryDelay: 1 }));
    const state = client.getQueryState(query.queryKey)!;
    assert.equal(requests, 1);
    assert.equal(state.data, ready);
    assert.equal(dashboardIssue(state.data, state.error), "timeout");
  } finally {
    client.clear();
  }
});

test("IC-F8: popover status queryKey isolates overlapping agentIds across hosts in a shared QueryClient", async () => {
  const client = new QueryClient();
  try {
    const keyA = popoverStatusQueryKey("host-a", "agent-1");
    const keyB = popoverStatusQueryKey("host-b", "agent-1");
    assert.notDeepEqual(keyA, keyB);
    client.setQueryData(keyA, { host: "host-a", usedTokens: 250_000 });
    assert.equal(client.getQueryData(keyB), undefined);
    client.setQueryData(keyB, { host: "host-b", usedTokens: 40_000 });
    assert.deepEqual(client.getQueryData(keyA), { host: "host-a", usedTokens: 250_000 });
    assert.deepEqual(client.getQueryData(keyB), { host: "host-b", usedTokens: 40_000 });
  } finally {
    client.clear();
  }
});
