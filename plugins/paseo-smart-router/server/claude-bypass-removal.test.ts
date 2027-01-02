import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProviderRuntimeMeta } from "../shared/provider-family";
import { SMART_ROUTER_AUTO_BYPASS_REMOVAL_ACTION_ID } from "../shared/label-guards";
import { DEFAULT_SMART_ROUTER_CONFIG, type SmartRouterConfig } from "../shared/settings";
import { RuleReadGuardManager } from "./agy-rule-read-guard";
import { ClaudeBypassRemovalCoordinator } from "./claude-bypass-removal";
import { NativeModeGuardCoordinator } from "./native-mode-guard";

interface FakeAgent {
  id: string;
  workspaceId: string | null;
  provider: string;
  cwd: string;
  status: string;
  archivedAt: string | null;
  currentModeId: string | null;
  labels: Record<string, string>;
  metadata: Record<string, unknown>;
  options?: Record<string, unknown> | null;
  pendingPermissions: Array<{
    id: string;
    kind: string;
    name?: string;
    description?: string;
    input?: Record<string, unknown>;
  }>;
}

const COMPOUND_RM_REQUEST = {
  id: "perm-rm-1",
  kind: "tool",
  name: "Bash",
  description:
    "Dangerous rm operation on '../probe/*': Claude Code can't follow the directory changes in this command, so it can't tell what that would remove",
  input: { command: "cd /tmp/demo/src && rm ../probe/*; ls -la ../probe" },
};

let tempRoot = "";
let homeDir = "";
let paseoHome = "";
let managedSettingsPath = "";
let projectDir = "";
let workDir = "";

beforeEach(async () => {
  tempRoot = await mkdtemp(join(tmpdir(), "claude-bypass-rm-"));
  homeDir = join(tempRoot, "home");
  paseoHome = join(homeDir, ".paseo");
  managedSettingsPath = join(tempRoot, "managed-settings.json");
  projectDir = join(tempRoot, "repo");
  workDir = join(projectDir, "sub");
  await mkdir(join(homeDir, ".claude"), { recursive: true });
  await mkdir(paseoHome, { recursive: true });
  await mkdir(workDir, { recursive: true });
  await writeFile(
    join(homeDir, ".claude", "settings.json"),
    JSON.stringify({ permissions: { allow: [], deny: [], defaultMode: "auto" }, hooks: {} }),
  );
  await writeFile(join(paseoHome, "config.json"), JSON.stringify({ agents: { providers: {} } }));
});

afterEach(async () => {
  if (tempRoot) await rm(tempRoot, { recursive: true, force: true });
});

function createHarness(options: {
  enabled?: boolean;
  hasReadOnlyMarker?: (id: string) => Promise<boolean>;
  agents: FakeAgent[];
  providerMeta?: ProviderRuntimeMeta[];
}) {
  const byId = new Map(options.agents.map((a) => [a.id, a]));
  const responses: Array<{ agentId: string; requestId: string; response: unknown }> = [];
  let config: SmartRouterConfig = {
    ...DEFAULT_SMART_ROUTER_CONFIG,
    policy: {
      ...DEFAULT_SMART_ROUTER_CONFIG.policy,
      claudeBypassCompoundRemoval: options.enabled ?? true,
    },
  };

  const paseo = {
    agents: {
      list: async () => ({
        entries: Array.from(byId.values()).map((agent) => ({ agent, project: null })),
        pageInfo: { hasMore: false, nextCursor: null },
      }),
      ref: (id: string) => ({
        id,
        refresh: async () => {
          const agent = byId.get(id);
          return agent ? { agent, project: null } : null;
        },
        respondToPermission: async (req: { requestId: string; response: unknown }) => {
          responses.push({ agentId: id, requestId: req.requestId, response: req.response });
          const agent = byId.get(id);
          if (agent) {
            agent.pendingPermissions = agent.pendingPermissions.filter(
              (p) => p.id !== req.requestId,
            );
          }
        },
      }),
    },
  } as never;

  const coordinator = new ClaudeBypassRemovalCoordinator({
    getConfig: () => config,
    hasReadOnlyMarker: options.hasReadOnlyMarker,
    isSettingsUsable: () => true,
    getProviderMeta: async () => options.providerMeta ?? [],
    homeDir,
    paseoHome,
    managedSettingsPath,
    retryDelaysMs: [0],
  });
  for (const agent of options.agents) {
    coordinator.onOpenBefore({ agentId: agent.id });
  }

  return {
    coordinator,
    paseo,
    responses,
    setEnabled(next: boolean) {
      config = {
        ...config,
        policy: { ...config.policy, claudeBypassCompoundRemoval: next },
      };
    },
  };
}

function makeClaudeAgent(overrides: Partial<FakeAgent> = {}): FakeAgent {
  return {
    id: "agent-claude-1",
    workspaceId: "wks-projectless",
    provider: "claude",
    cwd: workDir,
    status: "running",
    archivedAt: null,
    currentModeId: "bypassPermissions",
    labels: {},
    metadata: {},
    options: null,
    pendingPermissions: [COMPOUND_RM_REQUEST],
    ...overrides,
  };
}

test("auto-approves compound dangerousRemoval pre-broadcast in native Claude bypassPermissions with clean settings", async () => {
  const agent = makeClaudeAgent({ pendingPermissions: [] });
  const h = createHarness({ agents: [agent] });

  const decision = await h.coordinator.onPermissionBefore(
    { agent: agent as never, request: COMPOUND_RM_REQUEST as never },
    h.paseo,
  );

  expect(decision).toEqual({ type: "allow" });
  expect(h.responses).toEqual([]);
});

test("fails closed with passthrough when launch env was not observed (post-reload) or hook signal aborts", async () => {
  const agent = makeClaudeAgent({ pendingPermissions: [] });
  const coord = new ClaudeBypassRemovalCoordinator({
    getConfig: () => ({
      ...DEFAULT_SMART_ROUTER_CONFIG,
      policy: { ...DEFAULT_SMART_ROUTER_CONFIG.policy, claudeBypassCompoundRemoval: true },
    }),
    isSettingsUsable: () => true,
    getProviderMeta: async () => [],
    homeDir,
    paseoHome,
    managedSettingsPath,
    retryDelaysMs: [0],
  });
  const paseo = {
    agents: {
      list: async () => ({ entries: [{ agent, project: null }], pageInfo: { hasMore: false, nextCursor: null } }),
      ref: () => ({
        refresh: async () => ({ agent, project: null }),
        respondToPermission: async () => {
          throw new Error("must not respond when launch env is unproven");
        },
      }),
    },
  } as never;

  // Unobserved open (e.g. plugin reloaded after session started) fails closed.
  expect(
    await coord.onPermissionBefore({ agent: agent as never, request: COMPOUND_RM_REQUEST as never }, paseo),
  ).toEqual({ type: "passthrough" });

  // Observed open with aborted signal also fails closed immediately.
  coord.onOpenBefore({ agentId: agent.id });
  const ac = new AbortController();
  ac.abort();
  expect(
    await coord.onPermissionBefore(
      { agent: agent as never, request: COMPOUND_RM_REQUEST as never },
      paseo,
      ac.signal,
    ),
  ).toEqual({ type: "passthrough" });
});

test("supports custom profiles extending native claude via isolatedHomePath and rejects unrelated claude-* providers", async () => {
  const isolatedDir = join(tempRoot, "isolated-claude");
  await mkdir(isolatedDir, { recursive: true });
  await writeFile(join(isolatedDir, "settings.json"), JSON.stringify({ permissions: { ask: [] }, hooks: {} }));

  const extendingAgent = makeClaudeAgent({ id: "agent-ext", provider: "claude-work", pendingPermissions: [] });
  const spoofedAgent = makeClaudeAgent({
    id: "agent-spoof",
    provider: "claude-proxy",
    pendingPermissions: [],
  });

  const providerMeta: ProviderRuntimeMeta[] = [
    {
      id: "claude-work",
      label: "Claude Work",
      extendsProvider: "claude",
      baseFamily: "claude",
      enabled: true,
      isCustomProfile: true,
      billingMode: "subscription",
      hasApiKeyEnv: false,
      baseUrlHost: null,
      isolatedHomePath: isolatedDir,
      authStatus: "authenticated",
      accountLabel: null,
    },
    {
      id: "claude-proxy",
      label: "Custom Proxy",
      extendsProvider: null,
      baseFamily: "claude",
      enabled: true,
      isCustomProfile: true,
      billingMode: "metered",
      hasApiKeyEnv: true,
      baseUrlHost: "example.invalid",
      isolatedHomePath: null,
      authStatus: "authenticated",
      accountLabel: null,
    },
  ];

  const h = createHarness({ agents: [extendingAgent, spoofedAgent], providerMeta });
  expect(
    await h.coordinator.onPermissionBefore(
      { agent: extendingAgent as never, request: COMPOUND_RM_REQUEST as never },
      h.paseo,
    ),
  ).toEqual({ type: "allow" });
  expect(
    await h.coordinator.onPermissionBefore(
      { agent: spoofedAgent as never, request: { ...COMPOUND_RM_REQUEST, id: "perm-spoof" } as never },
      h.paseo,
    ),
  ).toEqual({ type: "passthrough" });

  // Isolated home containing permissions.ask must fail closed even when default ~/.claude is clean.
  await writeFile(
    join(isolatedDir, "settings.local.json"),
    JSON.stringify({ permissions: { ask: ["Bash(rm *)"] } }),
  );
  expect(
    await h.coordinator.onPermissionBefore(
      { agent: extendingAgent as never, request: { ...COMPOUND_RM_REQUEST, id: "perm-rm-2" } as never },
      h.paseo,
    ),
  ).toEqual({ type: "passthrough" });
});

test("fails closed on disabled toggle, non-bypass modes, opt-out, non-rm prompts, and unsafe settings/hooks/overrides", async () => {
  // 1. Disabled toggle
  {
    const agent = makeClaudeAgent();
    const h = createHarness({ enabled: false, agents: [agent] });
    await h.coordinator.onPermissionBefore(
      { agent: agent as never, request: COMPOUND_RM_REQUEST as never },
      h.paseo,
    );
    expect(h.responses).toHaveLength(0);
  }

  // 2. Non-bypass modes
  for (const mode of ["default", "auto", "acceptEdits", "plan", null]) {
    const agent = makeClaudeAgent({ currentModeId: mode });
    const h = createHarness({ agents: [agent] });
    await h.coordinator.onPermissionBefore(
      { agent: agent as never, request: COMPOUND_RM_REQUEST as never },
      h.paseo,
    );
    expect(h.responses).toHaveLength(0);
  }

  // 3. Opt-out via label or metadata
  for (const patch of [
    { labels: { "smart-router.keep-mode": "true" } },
    { metadata: { "smart-router.keepMode": true } },
    { labels: { "workflow.role": "reviewer" } },
    { metadata: { "workflow.cleanroom": true } },
  ]) {
    const agent = makeClaudeAgent(patch);
    const h = createHarness({ agents: [agent] });
    const decision = await h.coordinator.onPermissionBefore(
      { agent: agent as never, request: COMPOUND_RM_REQUEST as never },
      h.paseo,
    );
    expect(decision).toEqual({ type: "passthrough" });
    expect(h.responses).toHaveLength(0);
  }

  // 4. Non-compound-rm requests
  for (const req of [
    { id: "q1", kind: "question", name: "AskUserQuestion", description: COMPOUND_RM_REQUEST.description, input: COMPOUND_RM_REQUEST.input },
    { id: "p1", kind: "plan", name: "ExitPlanMode", description: COMPOUND_RM_REQUEST.description, input: COMPOUND_RM_REQUEST.input },
    { id: "e1", kind: "tool", name: "Edit", description: COMPOUND_RM_REQUEST.description, input: COMPOUND_RM_REQUEST.input },
    { id: "b1", kind: "tool", name: "Bash", description: "Ask rule matched", input: { command: "cd /tmp && rm -rf foo" } },
    { id: "b2", kind: "tool", name: "Bash", description: COMPOUND_RM_REQUEST.description, input: { command: "cd /tmp && echo hello" } },
    // Single-command rm without compound shell separator must never match compound subcommandResults.
    { id: "b3", kind: "tool", name: "Bash", description: COMPOUND_RM_REQUEST.description, input: { command: "rm ../probe/*" } },
  ]) {
    const agent = makeClaudeAgent({ pendingPermissions: [req] });
    const h = createHarness({ agents: [agent] });
    await h.coordinator.onPermissionBefore(
      { agent: agent as never, request: req as never },
      h.paseo,
    );
    expect(h.responses).toHaveLength(0);
  }

  // 5. Live options.settings or Paseo provider extraArgs override
  {
    const agent = makeClaudeAgent({ options: { settings: { permissions: { ask: ["Bash(*)"] } } } });
    const h = createHarness({ agents: [agent] });
    await h.coordinator.onPermissionBefore(
      { agent: agent as never, request: COMPOUND_RM_REQUEST as never },
      h.paseo,
    );
    expect(h.responses).toHaveLength(0);
  }
  {
    await writeFile(
      join(paseoHome, "config.json"),
      JSON.stringify({ agents: { providers: { claude: { extraArgs: ["--settings", "/tmp/x.json"] } } } }),
    );
    const agent = makeClaudeAgent();
    const h = createHarness({ agents: [agent] });
    await h.coordinator.onPermissionBefore(
      { agent: agent as never, request: COMPOUND_RM_REQUEST as never },
      h.paseo,
    );
    expect(h.responses).toHaveLength(0);
    await writeFile(join(paseoHome, "config.json"), JSON.stringify({ agents: { providers: {} } }));
  }

  // 6. Ancestor project .claude/settings.json ask rule, PreToolUse hook, nested permissions.disableBypassPermissionsMode, managed-settings.d, linked worktree main checkout, malformed JSON
  const projectClaudeDir = join(projectDir, ".claude");
  const managedDropInDir = join(tempRoot, "managed-settings.d");
  await mkdir(projectClaudeDir, { recursive: true });
  await mkdir(managedDropInDir, { recursive: true });
  for (const [filePath, content] of [
    [join(projectClaudeDir, "settings.json"), JSON.stringify({ permissions: { ask: ["Bash(rm *)"] } })],
    [join(projectClaudeDir, "settings.local.json"), JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash" }] } })],
    [managedSettingsPath, JSON.stringify({ permissions: { disableBypassPermissionsMode: "disable" } })],
    [join(managedDropInDir, "10-policy.json"), JSON.stringify({ permissions: { ask: ["Bash(*)"] } })],
    [join(projectClaudeDir, "settings.json"), "{invalid json"],
  ] as const) {
    await writeFile(filePath, content);
    const agent = makeClaudeAgent();
    const h = createHarness({ agents: [agent] });
    await h.coordinator.onPermissionBefore(
      { agent: agent as never, request: COMPOUND_RM_REQUEST as never },
      h.paseo,
    );
    expect(h.responses).toHaveLength(0);
    await rm(filePath, { force: true });
  }

  // 7. Linked Git worktree inherits main checkout .claude/settings.local.json ask rule.
  const mainCheckout = join(tempRoot, "main-checkout");
  const linkedWt = join(tempRoot, "linked-wt");
  await mkdir(join(mainCheckout, ".git", "worktrees", "wt1"), { recursive: true });
  await mkdir(join(mainCheckout, ".claude"), { recursive: true });
  await mkdir(linkedWt, { recursive: true });
  await writeFile(join(linkedWt, ".git"), `gitdir: ${join(mainCheckout, ".git", "worktrees", "wt1")}\n`);
  await writeFile(
    join(mainCheckout, ".claude", "settings.local.json"),
    JSON.stringify({ permissions: { ask: ["Bash(rm *)"] } }),
  );
  {
    const agent = makeClaudeAgent({ cwd: linkedWt });
    const h = createHarness({ agents: [agent] });
    await h.coordinator.onPermissionBefore(
      { agent: agent as never, request: COMPOUND_RM_REQUEST as never },
      h.paseo,
    );
    expect(h.responses).toHaveLength(0);
  }

  // 8. Live config.json CLAUDE_CONFIG_DIR overrides stale cached providerMeta.isolatedHomePath.
  const staleCleanDir = join(tempRoot, "stale-clean");
  const liveAskDir = join(tempRoot, "live-ask");
  await mkdir(staleCleanDir, { recursive: true });
  await mkdir(liveAskDir, { recursive: true });
  await writeFile(join(staleCleanDir, "settings.json"), JSON.stringify({ permissions: {}, hooks: {} }));
  await writeFile(join(liveAskDir, "settings.json"), JSON.stringify({ permissions: { ask: ["Bash(*)"] } }));
  await writeFile(
    join(paseoHome, "config.json"),
    JSON.stringify({ agents: { providers: { work: { extends: "claude", env: { CLAUDE_CONFIG_DIR: liveAskDir } } } } }),
  );
  {
    const agent = makeClaudeAgent({ provider: "work" });
    const h = createHarness({
      agents: [agent],
      providerMeta: [
        {
          id: "work",
          label: "Work",
          extendsProvider: "claude",
          baseFamily: "claude",
          enabled: true,
          isCustomProfile: true,
          billingMode: "subscription",
          hasApiKeyEnv: false,
          baseUrlHost: null,
          isolatedHomePath: staleCleanDir,
          authStatus: "authenticated",
          accountLabel: null,
        },
      ],
    });
    await h.coordinator.onPermissionBefore(
      { agent: agent as never, request: COMPOUND_RM_REQUEST as never },
      h.paseo,
    );
    expect(h.responses).toHaveLength(0);
  }
  await writeFile(join(paseoHome, "config.json"), JSON.stringify({ agents: { providers: {} } }));
});

test("rechecks live mode/opt-out after async policy I/O and isolates inFlight across off/on toggle generations", async () => {
  // 1. Mode downgrade during async getProviderMeta aborts send (TOCTOU).
  const agent = makeClaudeAgent();
  const responses: unknown[] = [];
  let releaseMeta!: () => void;
  const metaGate = new Promise<void>((r) => {
    releaseMeta = r;
  });
  let config: SmartRouterConfig = {
    ...DEFAULT_SMART_ROUTER_CONFIG,
    policy: { ...DEFAULT_SMART_ROUTER_CONFIG.policy, claudeBypassCompoundRemoval: true },
  };
  const paseo = {
    agents: {
      list: async () => ({ entries: [{ agent, project: null }], pageInfo: { hasMore: false, nextCursor: null } }),
      ref: () => ({
        refresh: async () => ({ agent, project: null }),
        respondToPermission: async (req: unknown) => {
          responses.push(req);
          agent.pendingPermissions = [];
        },
      }),
    },
  } as never;

  const coord = new ClaudeBypassRemovalCoordinator({
    getConfig: () => config,
    isSettingsUsable: () => true,
    getProviderMeta: async () => {
      await metaGate;
      return [];
    },
    homeDir,
    paseoHome,
    managedSettingsPath,
    retryDelaysMs: [0],
  });
  coord.onOpenBefore({ agentId: agent.id });

  const firstRun = coord.onPermissionBefore(
    { agent: agent as never, request: COMPOUND_RM_REQUEST as never },
    paseo,
  );
  await new Promise((r) => setTimeout(r, 10));
  agent.currentModeId = "default";
  releaseMeta();
  expect(await firstRun).toEqual({ type: "passthrough" });
  expect(responses).toHaveLength(0);

  // 2. Toggle OFF then ON mid-flight does not let stale gen-1 hook allow or swallow gen-2 recovery.
  agent.currentModeId = "bypassPermissions";
  let releaseStale!: () => void;
  let calls = 0;
  const coord2 = new ClaudeBypassRemovalCoordinator({
    getConfig: () => config,
    isSettingsUsable: () => true,
    getProviderMeta: async () => {
      calls += 1;
      if (calls === 1) await new Promise<void>((r) => { releaseStale = r; });
      return [];
    },
    homeDir,
    paseoHome,
    managedSettingsPath,
    retryDelaysMs: [0],
  });
  coord2.onOpenBefore({ agentId: agent.id });
  const staleRun = coord2.onPermissionBefore(
    { agent: agent as never, request: COMPOUND_RM_REQUEST as never },
    paseo,
  );
  await new Promise((r) => setTimeout(r, 10));
  config = { ...config, policy: { ...config.policy, claudeBypassCompoundRemoval: false } };
  coord2.reset();
  config = { ...config, policy: { ...config.policy, claudeBypassCompoundRemoval: true } };
  await coord2.recover(paseo);
  releaseStale();
  expect(await staleRun).toEqual({ type: "passthrough" });
  expect(responses).toHaveLength(1);
});

test("cold-start custom profile extending claude never lets NativeModeGuard bypass permissions.ask or double-approve", async () => {
  const workDirIsolated = join(tempRoot, "work-claude");
  await mkdir(workDirIsolated, { recursive: true });
  await writeFile(
    join(workDirIsolated, "settings.json"),
    JSON.stringify({ permissions: { ask: ["Bash(rm *)"] }, hooks: {} }),
  );
  await writeFile(
    join(paseoHome, "config.json"),
    JSON.stringify({ agents: { providers: { work: { extends: "claude", env: { CLAUDE_CONFIG_DIR: workDirIsolated } } } } }),
  );

  const agent = makeClaudeAgent({
    id: "agent-work-1",
    provider: "work",
    labels: { "paseo.schedule-id": "sched-1" },
    metadata: {
      "smart-router.pendingNativeMode": {
        agentId: "agent-work-1",
        provider: "work",
        turnId: "turn-1",
        fromModeId: "plan",
        fromPlan: false,
        toModeId: "bypassPermissions",
      },
    },
  });
  (agent as Record<string, unknown>).activeTurn = { turnId: "turn-1" };
  (agent as Record<string, unknown>).availableModes = [
    { id: "plan", isUnattended: false },
    { id: "bypassPermissions", isUnattended: true },
  ];

  const responses: Array<unknown> = [];
  const claimed = new Set<string>();
  const tryClaimRequest = (a: string, r: string) => {
    const k = `${a}:${r}`;
    if (claimed.has(k)) return false;
    claimed.add(k);
    return true;
  };
  const cfg: SmartRouterConfig = {
    ...DEFAULT_SMART_ROUTER_CONFIG,
    policy: {
      ...DEFAULT_SMART_ROUTER_CONFIG.policy,
      nativeUnattendedModeGuard: true,
      claudeBypassCompoundRemoval: true,
    },
  };
  // Cold usageCache: peekProviderMeta() returns [] while getProviderMeta() returns empty/unavailable too.
  const coldUsageCache = {
    peekProviderMeta: () => [],
    getProviderMeta: async () => [],
  } as never;

  const paseo = {
    agents: {
      list: async () => ({ entries: [{ agent, project: null }], pageInfo: { hasMore: false, nextCursor: null } }),
      ref: () => ({
        refresh: async () => ({ agent, project: null }),
        setMetadata: async () => {},
        setOptions: async () => {},
        respondToPermission: async (req: unknown) => {
          responses.push(req);
          agent.pendingPermissions = [];
        },
      }),
    },
  } as never;

  const guard = new NativeModeGuardCoordinator({
    getConfig: () => cfg,
    isSettingsUsable: () => true,
    usageCache: coldUsageCache,
    tryClaimRequest,
  });
  const bypass = new ClaudeBypassRemovalCoordinator({
    getConfig: () => cfg,
    isSettingsUsable: () => true,
    getProviderMeta: async () => [],
    tryClaimRequest,
    homeDir,
    paseoHome,
    managedSettingsPath,
    retryDelaysMs: [0],
  });

  await Promise.all([guard.recover(paseo), bypass.recover(paseo)]);
  expect(responses).toHaveLength(0);
  guard.dispose();
  bypass.dispose();
});

test("persisted, late and unreadable restrictions prevent Claude bypass approval and recovery", async () => {
  const agent = makeClaudeAgent();
  const markers = new RuleReadGuardManager({ paseoHome, homeOverride: homeDir });
  await markers.onOpenBefore({
    agentId: agent.id, purpose: "interactive", background: false, metadata: {}, labels: { "workflow.access": "ro" },
  });
  markers.dispose();
  const next = new RuleReadGuardManager({ paseoHome, homeOverride: homeDir });
  try {
    for (const state of ["present", "unreadable", "late"]) {
      let recovering = false;
      const h = createHarness({ agents: [agent], hasReadOnlyMarker: async id => {
        if (state === "unreadable") throw new Error("marker unavailable");
        if (state === "late" && recovering) { recovering = false; return false; }
        return next.hasReadOnlyMarker(id);
      } });
      expect(await h.coordinator.onPermissionBefore({ agent: agent as never, request: COMPOUND_RM_REQUEST as never }, h.paseo))
        .toEqual({ type: "passthrough" });
      recovering = true;
      await h.coordinator.recover(h.paseo);
      expect(h.responses).toEqual([]);
      h.coordinator.dispose();
    }
  } finally { next.dispose(); }
});

test("startup recover picks up pending compound dangerousRemoval for observed sessions with provenance actionId", async () => {
  const agent = makeClaudeAgent();
  const h = createHarness({ agents: [agent] });

  await h.coordinator.recover(h.paseo);

  expect(h.responses).toHaveLength(1);
  expect(h.responses[0]).toEqual({
    agentId: "agent-claude-1",
    requestId: "perm-rm-1",
    response: {
      behavior: "allow",
      selectedActionId: SMART_ROUTER_AUTO_BYPASS_REMOVAL_ACTION_ID,
    },
  });
});

test("Paseo >=0.22.5 pre-pending agent.permission.before returns { type: 'allow' } while still failing closed on TOCTOU and resolved 0.22.4 requests", async () => {
  // 1. Pre-pending hook (agent.pendingPermissions is empty until hook returns): returns decision directly.
  {
    const agent = makeClaudeAgent({ pendingPermissions: [] });
    const h = createHarness({ agents: [agent] });
    const decision = await h.coordinator.onPermissionBefore(
      { agent: agent as never, request: COMPOUND_RM_REQUEST as never },
      h.paseo,
    );
    expect(decision).toEqual({ type: "allow" });
    expect(h.responses).toHaveLength(0);
  }

  // 2. Pre-pending hook still fails closed if mode leaves bypassPermissions during async policy checks.
  {
    const agent = makeClaudeAgent({ pendingPermissions: [] });
    let refreshCount = 0;
    const h = createHarness({ agents: [agent] });
    const paseoWithMutatingRefresh = {
      agents: {
        ref: (id: string) => ({
          id,
          refresh: async () => {
            refreshCount += 1;
            if (refreshCount >= 2) agent.currentModeId = "default";
            return { agent, project: null };
          },
          respondToPermission: async (req: { requestId: string; response: unknown }) => {
            h.responses.push({ agentId: id, requestId: req.requestId, response: req.response });
          },
        }),
      },
    } as never;
    const decision = await h.coordinator.onPermissionBefore(
      { agent: agent as never, request: COMPOUND_RM_REQUEST as never },
      paseoWithMutatingRefresh,
    );
    expect(decision).toEqual({ type: "passthrough" });
    expect(h.responses).toHaveLength(0);
  }

  // 3. Pre-pending hook fails closed when Claude settings have permissions.ask.
  {
    await writeFile(
      join(homeDir, ".claude", "settings.local.json"),
      JSON.stringify({ permissions: { ask: ["Bash(rm *)"] } }),
    );
    const agent = makeClaudeAgent({ pendingPermissions: [] });
    const h = createHarness({ agents: [agent] });
    const decision = await h.coordinator.onPermissionBefore(
      { agent: agent as never, request: COMPOUND_RM_REQUEST as never },
      h.paseo,
    );
    expect(decision).toEqual({ type: "passthrough" });
    expect(h.responses).toHaveLength(0);
    await rm(join(homeDir, ".claude", "settings.local.json"), { force: true });
  }

  // 4. Post-insert request resolved/denied during async I/O must NOT return { type: 'allow' }.
  {
    const agent = makeClaudeAgent({ pendingPermissions: [COMPOUND_RM_REQUEST] });
    let refreshCount = 0;
    const h = createHarness({ agents: [agent] });
    const paseoWhereRequestResolvesMidCheck = {
      agents: {
        ref: (id: string) => ({
          id,
          refresh: async () => {
            refreshCount += 1;
            if (refreshCount >= 2) agent.pendingPermissions = [];
            return { agent, project: null };
          },
          respondToPermission: async (req: { requestId: string; response: unknown }) => {
            h.responses.push({ agentId: id, requestId: req.requestId, response: req.response });
          },
        }),
      },
    } as never;
    const decision = await h.coordinator.onPermissionBefore(
      { agent: agent as never, request: COMPOUND_RM_REQUEST as never },
      paseoWhereRequestResolvesMidCheck,
    );
    expect(decision).toEqual({ type: "passthrough" });
    expect(h.responses).toHaveLength(0);
  }
});
