import { setSystemTime, test } from "bun:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { basename, resolve } from "node:path";
import { setImmediate } from "node:timers/promises";

const directory = process.cwd();
const plugin = basename(directory);
const require = createRequire(resolve(directory, "package.json"));

// The daemon ships a separate module per installation. Only the host supplies native UI.
async function buildClient() {
  const result = await Bun.build({
    entrypoints: [resolve(directory, "index.client.tsx")],
    target: "browser",
    format: "cjs",
    external: ["@getpaseo/plugin", "@getpaseo/plugin/*", "react", "react/*", "react-native", "zod", "@tanstack/react-query"],
  });
  assert.ok(result.success, result.logs.join("\n"));
  const code = await result.outputs[0].text();
  const native = {
    Platform: { OS: "android", select: (choices) => choices.android ?? choices.default },
    StyleSheet: { create: (styles) => styles },
    TurboModuleRegistry: { get: () => null },
  };
  const load = (name) => name === "react-native" ? native : require(name);
  const factory = new Function("module", "exports", "require", code);
  return () => {
    const module = { exports: {} };
    factory(module, module.exports, load);
    return module.exports.default;
  };
}

async function measure(contribute, n, legacy) {
  const entries = Array.from({ length: n }, (_, i) => ({
    agent: { id: "agent-" + i, workspaceId: "workspace-" + i, background: false, internal: false, archivedAt: null },
  }));
  const observers = [];
  const streams = new Map();
  const buttons = new Set();
  const noop = () => {};
  let calls = 0;
  const directory = (rows, type) => ({
    async list() {
      calls++;
      return { entries: rows, pageInfo: { hasMore: false }, subscription: {
        subscribe(observer) {
          observers.push({ observer, type, rows });
          observer.snapshot({ entries: rows });
          return noop;
        },
      } };
    },
    ref: () => ({ refresh: async () => { calls++; return null; } }),
  });
  const client = {
    paseo: {
      agents: directory(entries, "agent"),
      workspaces: directory(entries.map(({ agent }) => ({ id: agent.workspaceId })), "workspace"),
      hosts: { list: async () => { calls++; return { self: { serverId: "test-host", label: "Test" }, hosts: [] }; } },
    },
    async rpc(contract) {
      calls++;
      if (contract.name.startsWith("settings.")) return { status: "ready", values: {} };
      return { initialized: true, failed: 0 };
    },
    subscribe(contract, input, notify) {
      calls++;
      streams.set(contract.name, { input, notify });
      return Object.assign(noop, { ready: Promise.resolve(), release: async () => {} });
    },
    addComposerPill({ agentId }) {
      assert.ok(!buttons.has(agentId));
      buttons.add(agentId);
      return { remove: () => buttons.delete(agentId) };
    },
    addComposerPillItem: legacy ? undefined : () => noop,
    openScreen: noop,
    onNotificationOpen: () => noop,
  };
  const dispose = contribute(new Proxy(client, {
    get: (target, key) => key in target ? target[key] : key.startsWith("add") ? () => noop : undefined,
  }));
  try {
    await setImmediate();
    const cold = calls;
    assert.ok(cold > 0, "The plugin must register its host");
    if (plugin === "paseo-idle-compact") assert.equal(streams.size, 0, "No composer is visible");
    if (legacy) {
      const stream = streams.get("canvas_presence");
      assert.equal(stream?.input.workspaceIds.length, n);
      stream.notify({ active: ["workspace-0"], placement: "explorer" });
      assert.deepEqual([...buttons], ["agent-0"]);
    }
    // Replay after the former negative-cache lifetime as well as within one update burst.
    setSystemTime(Date.now() + 22_000);
    for (const { observer, type, rows } of observers) {
      for (const row of rows) {
        const item = type === "agent" ? row.agent : row;
        observer.update({ type: type + "_update", payload: { kind: "upsert", [type]: { ...item, title: "Updated" } } });
      }
      observer.snapshot({ entries: rows });
    }
    await setImmediate();
    if (legacy) {
      streams.get("canvas_presence").notify({ active: [], placement: "explorer" });
      assert.equal(buttons.size, 0);
    }
    return { cold, updates: calls - cold };
  } finally {
    setSystemTime();
    dispose();
  }
}

test(plugin + " bounds cold and ordinary client traffic independently of directory size", async () => {
  const load = await buildClient();
  for (const legacy of plugin === "paseo-design-canvas" ? [false, true] : [false]) {
    const single = await measure(load(), 1, legacy);
    const many = await measure(load(), 100, legacy);
    assert.deepEqual(many, single);
    assert.equal(many.updates, 0);
  }
});
