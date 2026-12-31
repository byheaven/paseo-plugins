import { setSystemTime, test } from "bun:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { basename, resolve } from "node:path";
import { setImmediate } from "node:timers/promises";

const directory = process.cwd();
const plugin = basename(directory);
const require = createRequire(resolve(directory, "package.json"));

const BARE_ID_RE = /^[a-z][a-z0-9-]*$/;
const ACTION_ID_RE = /^[a-z][a-z0-9-]*(?:\.[a-z0-9-]+)*$/;
const TIMELINE_ITEM_TYPES = new Set([
  "user_message",
  "assistant_message",
  "reasoning",
  "tool_call",
  "todo",
  "notification",
  "error",
  "compaction",
  "provider_switch",
]);
const ALLOWED_CLIENT_MODULES = new Set([
  "@getpaseo/plugin",
  "@getpaseo/plugin/client",
  "@getpaseo/plugin/client/ui",
  "@getpaseo/plugin/client/react-native",
  "react",
  "react/jsx-runtime",
  "react-native",
  "@tanstack/react-query",
  "zod",
]);

const validPluginMessages = new WeakSet();

function isReactComponent(value) {
  return typeof value === "function" || (typeof value === "object" && value !== null && "$$typeof" in value);
}

function requireId(raw, label) {
  const id = typeof raw === "string" ? raw.trim() : "";
  if (!BARE_ID_RE.test(id)) throw new Error(`Invalid ${label}: ${String(raw)}`);
  return id;
}

function requireActionId(raw, label) {
  const id = typeof raw === "string" ? raw.trim() : "";
  if (!ACTION_ID_RE.test(id)) {
    throw new Error(`Invalid ${label}: ${String(raw)} (expected a lowercase id like "list.next")`);
  }
  return id;
}

function hasText(value) {
  if (typeof value === "string") return value.trim().length > 0;
  return typeof value === "object" && value !== null && validPluginMessages.has(value);
}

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
  const pluginClient = require("@getpaseo/plugin/client");
  const wrappedPluginClient = {
    ...pluginClient,
    defineTranslations(...args) {
      const bundle = pluginClient.defineTranslations(...args);
      return {
        ...bundle,
        message(...msgArgs) {
          const msg = bundle.message(...msgArgs);
          if (typeof msg === "object" && msg !== null) validPluginMessages.add(msg);
          return msg;
        },
      };
    },
  };
  const load = (name) => {
    if (!ALLOWED_CLIENT_MODULES.has(name)) {
      throw new Error(`Module "${name}" is not available in plugin client code`);
    }
    if (name === "react-native") return native;
    if (name === "@getpaseo/plugin/client") return wrappedPluginClient;
    return require(name);
  };
  const factory = new Function("module", "exports", "require", code);
  return () => {
    const module = { exports: {} };
    factory(module, module.exports, load);
    assert.equal(typeof module.exports.default, "function", `Plugin ${plugin} must default export a function`);
    return module.exports.default;
  };
}

/**
 * Mirrors Paseo's runPluginClientBundle contribution checks so invalid components
 * (e.g. React.memo objects passed to addTimelineRenderer or addWorkspacePanel),
 * bad IDs, duplicates, or missing action bindings fail in CI before release.
 */
function createValidatingContributionApi(legacy) {
  const screens = new Set();
  const settingsScreens = new Set();
  const sidebarViews = new Set();
  const sidebarItems = { header: new Set(), footer: new Set() };
  const workspaceBadges = new Set();
  const composerItems = new Set();
  const composerPills = new Set();
  const newWorkspaceItems = new Set();
  const workspacePanels = new Set();
  const actions = new Set();
  const keybindings = new Set();
  const commandCenterItems = new Set();
  const slashCommands = new Set();
  const chatFooterItems = new Set();
  const codeBlockRenderers = new Set();
  const markdownMatchers = new Set();
  const timelineTransformers = new Set();
  const timelineRenderers = new Set();

  const track = (set, key) => {
    set.add(key);
    return () => set.delete(key);
  };

  const addSidebarEntry = (section, contribution) => {
    const id = requireId(contribution?.id, `sidebar ${section} item id`);
    if (sidebarItems[section].has(id)) throw new Error(`Duplicate sidebar ${section} item: ${id}`);
    if (!hasText(contribution?.title)) throw new Error(`Sidebar item ${id} has no title`);
    if (!isReactComponent(contribution?.Component)) throw new Error(`Sidebar item ${id} is not a component`);
    return track(sidebarItems[section], id);
  };

  const addPanel = (contribution) => {
    const id = requireId(contribution?.id, "workspace panel id");
    if (workspacePanels.has(id)) throw new Error(`Duplicate workspace panel: ${id}`);
    if (!hasText(contribution?.title)) throw new Error(`Workspace panel ${id} has no title`);
    if (typeof contribution?.Component !== "function") {
      throw new Error(`Workspace panel ${id} is not a component`);
    }
    if (contribution.params !== undefined && typeof contribution.params?.safeParse !== "function") {
      throw new Error(`Workspace panel ${id} has invalid params schema`);
    }
    return track(workspacePanels, id);
  };

  return {
    addScreen(contribution) {
      const id = requireId(contribution?.id, "screen id");
      if (screens.has(id)) throw new Error(`Duplicate screen: ${id}`);
      if (typeof contribution?.title !== "function" && !hasText(contribution?.title)) {
        throw new Error(`Screen ${id} needs a title`);
      }
      if (!isReactComponent(contribution?.Component)) throw new Error(`Screen ${id} is not a component`);
      return track(screens, id);
    },
    addSettingsScreen(contribution) {
      const id = requireId(contribution?.id, "settings screen id");
      if (settingsScreens.has(id)) throw new Error(`Duplicate settings screen: ${id}`);
      if (!hasText(contribution?.title)) throw new Error(`Invalid settings screen: ${id}`);
      if (!isReactComponent(contribution?.Component)) throw new Error(`Settings screen ${id} is not a component`);
      return track(settingsScreens, id);
    },
    addSidebarView(contribution) {
      const id = requireId(contribution?.id, "sidebar view id");
      if (sidebarViews.has(id)) throw new Error(`Duplicate sidebar view: ${id}`);
      if (!hasText(contribution?.title)) throw new Error(`Sidebar view ${id} has no title`);
      if (!isReactComponent(contribution?.Component)) throw new Error(`Sidebar view ${id} is not a component`);
      return track(sidebarViews, id);
    },
    addSidebarHeaderItem: (contribution) => addSidebarEntry("header", contribution),
    addSidebarFooterItem: (contribution) => addSidebarEntry("footer", contribution),
    addSidebarFooterIcon: (contribution) => addSidebarEntry("footer", contribution),
    addWorkspaceRowBadgeItem(contribution) {
      const id = requireId(contribution?.id, "workspace row badge item id");
      if (workspaceBadges.has(id)) throw new Error(`Duplicate workspace row badge item: ${id}`);
      if (!hasText(contribution?.title)) throw new Error(`Workspace row badge item ${id} has no title`);
      if (!isReactComponent(contribution?.Component)) {
        throw new Error(`Workspace row badge item ${id} is not a component`);
      }
      return track(workspaceBadges, id);
    },
    addComposerItem(contribution) {
      const id = requireId(contribution?.id, "composer item id");
      if (composerItems.has(id)) throw new Error(`Duplicate composer item: ${id}`);
      if (!isReactComponent(contribution?.Component)) throw new Error(`Composer item ${id} is not a component`);
      return track(composerItems, id);
    },
    addComposerPillItem: legacy
      ? undefined
      : (contribution) => {
          const id = requireId(contribution?.id, "composer pill item id");
          if (composerPills.has(id)) throw new Error(`Duplicate composer pill item: ${id}`);
          if (!hasText(contribution?.title)) throw new Error(`Composer pill item ${id} has no title`);
          if (!isReactComponent(contribution?.Component)) {
            throw new Error(`Composer pill item ${id} is not a component`);
          }
          return track(composerPills, id);
        },
    addNewWorkspaceItem(contribution) {
      const id = requireId(contribution?.id, "New workspace item id");
      if (newWorkspaceItems.has(id)) throw new Error(`Duplicate New workspace item: ${id}`);
      if (!isReactComponent(contribution?.Component)) {
        throw new Error(`New workspace item ${id} is not a component`);
      }
      return track(newWorkspaceItems, id);
    },
    addWorkspacePanel: addPanel,
    addAgentPanel: addPanel,
    addAction(contribution) {
      const id = requireActionId(contribution?.id, "action id");
      if (actions.has(id)) throw new Error(`Duplicate action: ${id}`);
      if (!hasText(contribution?.title)) throw new Error(`Action ${id} has no title`);
      if (contribution?.run !== undefined && typeof contribution.run !== "function") {
        throw new Error(`Action ${id} run must be a function`);
      }
      return track(actions, id);
    },
    addKeybinding(contribution) {
      const action = typeof contribution?.action === "string" ? contribution.action.trim() : "";
      if (!actions.has(action)) {
        throw new Error(`Unknown action "${String(contribution?.action)}": add it with client.addAction first`);
      }
      const id = contribution?.id === undefined ? action : requireActionId(contribution.id, "keybinding id");
      if (keybindings.has(id)) throw new Error(`Duplicate keybinding: ${id}`);
      if (typeof contribution?.combo !== "string" || !contribution.combo.trim()) {
        throw new Error(`Invalid combo for keybinding ${id}`);
      }
      if (contribution.when !== undefined) {
        if (typeof contribution.when !== "object" || contribution.when === null || Array.isArray(contribution.when)) {
          throw new Error(`Keybinding ${id}: when supports only scope`);
        }
        if (contribution.when.scope !== undefined) {
          requireActionId(contribution.when.scope, `keybinding ${id} scope`);
        }
      }
      return track(keybindings, id);
    },
    addCommandCenterItem(contribution) {
      const id = requireId(contribution?.id, "Command Center item id");
      if (commandCenterItems.has(id)) throw new Error(`Duplicate Command Center item: ${id}`);
      if ("action" in (contribution ?? {})) {
        const action = typeof contribution.action === "string" ? contribution.action.trim() : "";
        if (!actions.has(action)) {
          throw new Error(`Unknown action "${String(contribution.action)}": add it with client.addAction first`);
        }
      } else {
        if (!hasText(contribution?.title)) throw new Error(`Command Center item ${id} has no title`);
        if (typeof contribution?.onSelect !== "function") {
          throw new Error(`Command Center item ${id} has no callback`);
        }
      }
      return track(commandCenterItems, id);
    },
    addSlashCommand(contribution) {
      const name = requireId(contribution?.name, "client slash command name");
      if (slashCommands.has(name)) throw new Error(`Duplicate client slash command: ${name}`);
      if (!hasText(contribution?.description)) throw new Error(`Client slash command ${name} has no description`);
      if (typeof contribution?.onSubmit !== "function") {
        throw new Error(`Client slash command ${name} has no callback`);
      }
      return track(slashCommands, name);
    },
    addChatFooterItem(contribution) {
      const id = requireId(contribution?.id, "chat footer item id");
      if (chatFooterItems.has(id)) throw new Error(`Duplicate chat footer item: ${id}`);
      if (!isReactComponent(contribution?.Component)) {
        throw new Error(`Chat footer item ${id} is not a component`);
      }
      return track(chatFooterItems, id);
    },
    addCodeBlockRenderer(contribution) {
      const id = requireId(contribution?.id, "code block renderer id");
      if (codeBlockRenderers.has(id)) throw new Error(`Duplicate code block renderer: ${id}`);
      if (typeof contribution?.render !== "function") {
        throw new Error(`Code block renderer ${id} has no render function`);
      }
      return track(codeBlockRenderers, id);
    },
    addMarkdownMatcher(contribution) {
      const id = requireId(contribution?.id, "Markdown matcher id");
      if (markdownMatchers.has(id)) throw new Error(`Duplicate Markdown matcher: ${id}`);
      if (typeof contribution?.onPress !== "function") {
        throw new Error(`Markdown matcher ${id} has no onPress`);
      }
      return track(markdownMatchers, id);
    },
    addTimelineTransformer(contribution) {
      const id = requireId(contribution?.id, "timeline transformer id");
      if (timelineTransformers.has(id)) throw new Error(`Duplicate timeline transformer: ${id}`);
      if (!contribution?.query || typeof contribution.query.itemType !== "string") {
        throw new Error(`Timeline transformer ${id} has no item type`);
      }
      if (!TIMELINE_ITEM_TYPES.has(contribution.query.itemType)) {
        throw new Error(`Timeline transformer ${id}: unsupported item type "${contribution.query.itemType}"`);
      }
      if (typeof contribution.transform !== "function") {
        throw new Error(`Timeline transformer ${id} has no transform`);
      }
      return track(timelineTransformers, id);
    },
    addTimelineRenderer(contribution) {
      const kind = requireId(contribution?.kind, "timeline renderer kind");
      if (!Number.isInteger(contribution?.version) || contribution.version < 1) {
        throw new Error(`Timeline renderer ${kind} has invalid version`);
      }
      const key = `${kind}/${contribution.version}`;
      if (timelineRenderers.has(key)) throw new Error(`Duplicate timeline renderer: ${key}`);
      if (!contribution.schema || typeof contribution.schema.safeParse !== "function") {
        throw new Error(`Timeline renderer ${key} has no schema`);
      }
      if (typeof contribution.Component !== "function") {
        throw new Error(`Timeline renderer ${key} is not a component`);
      }
      return track(timelineRenderers, key);
    },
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
    ...createValidatingContributionApi(legacy),
    addComposerPill({ agentId }) {
      assert.ok(!buttons.has(agentId));
      buttons.add(agentId);
      return { remove: () => buttons.delete(agentId) };
    },
    openScreen: noop,
    onNotificationOpen: () => noop,
  };
  const dispose = contribute(new Proxy(client, {
    get: (target, key) => key in target ? target[key] : key.startsWith("add") ? () => noop : undefined,
  }));
  assert.equal(typeof dispose, "function", `Plugin ${plugin} contribution must return a cleanup function`);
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
