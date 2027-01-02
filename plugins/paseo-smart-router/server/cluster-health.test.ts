import { describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseSmartRouterConfig } from "../shared/settings";
import type { NormalizedUsageReport } from "../shared/usage-types";
import {
  ClusterHealthCollector,
  readLocalHostProjectsSnapshot,
  summarizeProcesses,
  matchBusyProcessPatterns,
  matchBusyProcessPatternsDetailed,
  parseMacVmStatAvailableBytes,
} from "./cluster-health";
import { hostHealthSnapshotSchema, recommendClusterHost } from "../shared/cluster";
import { assessHostCapacity, probeWorktree } from "./host-capacity";
import { CooldownStore } from "./cooldown-store";
import { probeCodexAppServerSnapshot } from "./engine-profile-probes";
import { HostStateEpochTracker } from "./state-epoch";
import { SmartRouterUsageCache } from "./usage-cache";

describe("parseMacVmStatAvailableBytes", () => {
  test("conservatively sums free, inactive, and speculative pages excluding purgeable overlap", () => {
    const sample = [
      "Mach Virtual Memory Statistics: (page size of 16384 bytes)",
      "Pages free:                                10000.",
      "Pages active:                             200000.",
      "Pages inactive:                           300000.",
      "Pages speculative:                         20000.",
      "Pages throttled:                               0.",
      "Pages wired down:                         150000.",
      "Pages purgeable:                           30000.",
    ].join("\n");

    const bytes = parseMacVmStatAvailableBytes(sample);
    expect(bytes).toBe((10000 + 300000 + 20000) * 16384);
  });

  test("returns null on empty or unparseable output", () => {
    expect(parseMacVmStatAvailableBytes("")).toBeNull();
    expect(parseMacVmStatAvailableBytes("unexpected output")).toBeNull();
  });
});

describe("matchBusyProcessPatterns", () => {
  test("matches configured process regexes case-insensitively and reports invalid regexes", () => {
    const psLines = [
      "/usr/sbin/syslogd",
      "/Users/dev/actions-runner/bin/Runner.Worker spawnclient 152 155",
      "xcodebuild -workspace App.xcworkspace -scheme App archive",
    ];

    const detailed = matchBusyProcessPatternsDetailed(psLines, [
      "Runner\\.Worker",
      "xcodebuild.*archive",
      "[unclosed-regex",
      "nonexistent-tool",
    ]);

    expect(detailed.matches).toEqual(["Runner\\.Worker", "xcodebuild.*archive"]);
    expect(detailed.invalidPatterns).toEqual(["[unclosed-regex"]);
    expect(matchBusyProcessPatterns(psLines, ["Runner\\.Worker"])).toEqual(["Runner\\.Worker"]);
  });

  test("returns empty array when no pattern matches", () => {
    expect(matchBusyProcessPatterns(["node server.js"], ["Runner\\.Worker"])).toEqual([]);
  });

  test("CL-13: rejects >120-char and high-backtracking regexes into invalidPatterns and flags truncated unmatched lines", () => {
    const evilInput = `${"a".repeat(40)}!`;
    const over121 = "x".repeat(121);
    const start = Date.now();
    const detailed = matchBusyProcessPatternsDetailed([evilInput], ["(a+)+$", over121]);
    const elapsedMs = Date.now() - start;
    expect(elapsedMs).toBeLessThan(200);
    expect(detailed.matches).toEqual([]);
    expect(detailed.invalidPatterns).toEqual(["(a+)+$", over121]);

    // Overly long process line whose tail was truncated must signal incomplete scan when unmatched.
    const longLine = `${"node ".repeat(1200)}Runner.Worker`;
    const truncRes = matchBusyProcessPatternsDetailed([longLine], ["Runner\\.Worker"]);
    expect((truncRes as { truncatedLines?: number }).truncatedLines).toBeGreaterThan(0);
  });
});

describe("ClusterHealthCollector credits freshness and stateEpoch isolation (CL-4, CL-6)", () => {
  const NOW = Date.parse("2026-12-26T10:00:00.000Z");

  test("CL-4: probeCodexAppServerSnapshot emits observedAt + credits state, and collectLocalHostHealth passes snapshotFetchedAtMs", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sr-cl4-"));
    const prevPath = process.env.PATH;
    try {
      const binDir = join(dir, "bin");
      await mkdir(binDir, { recursive: true, mode: 0o700 });
      const fakeCodex = join(binDir, "codex");
      await writeFile(
        fakeCodex,
        `#!/usr/bin/env node
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.id === 1) process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }) + "\\n");
  if (msg.id === 2) process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 2, result: { account: { type: "chatgpt", email: "plus@example.com", planType: "plus", accountId: "acct-plus" } } }) + "\\n");
  if (msg.id === 3) process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 3, result: { accountId: "acct-plus", rateLimits: { planType: "plus", primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: ${Math.floor((NOW + 3600_000) / 1000)} }, secondary: { usedPercent: 100, windowDurationMins: 10080, resetsAt: ${Math.floor((NOW + 86400_000) / 1000)} }, credits: { hasCredits: true, balance: 500, unlimited: false } } } }) + "\\n");
});
`,
        { mode: 0o755 },
      );

      const codexHome = join(dir, ".ai-accounts", "codex", "plus");
      await mkdir(codexHome, { recursive: true, mode: 0o700 });
      await chmod(codexHome, 0o700);
      await writeFile(
        join(codexHome, "auth.json"),
        JSON.stringify({ auth_mode: "chatgpt", tokens: { account_id: "acct-plus", access_token: "tok" } }),
        { mode: 0o600 },
      );

      const probed = await probeCodexAppServerSnapshot(codexHome, undefined, {
        homeOverride: dir,
        codexCommand: fakeCodex,
        now: () => NOW,
      });
      expect(probed.status).toBe("available");
      expect(probed.accountId).toBe("acct-plus");
      expect(probed.creditsState).toBe("positive");
      expect(probed.creditsRemaining).toBe(500);
      expect(probed.observedAt).toBe(new Date(NOW).toISOString());

      // Even if a report omits per-report observedAt, collectLocalHostHealth uses peekUsageSnapshot().fetchedAtMs.
      let clock = NOW;
      const reportNoObserved: NormalizedUsageReport = {
        sourceId: "codex-plus",
        status: "available",
        planLabel: "plus",
        accountLabel: "plus@example.com",
        authStatus: "authenticated",
        windows: [
          { id: "5h", label: "5h", usedPct: 100, remainingPct: 0, resetsAt: new Date(NOW + 3600_000).toISOString(), durationSeconds: 18000 },
          { id: "weekly", label: "Weekly", usedPct: 100, remainingPct: 0, resetsAt: new Date(NOW + 86400_000).toISOString(), durationSeconds: 604800 },
        ],
        balances: [{ id: "credits", label: "Credits", remaining: 500, unit: "credits" }],
      };
      const cache = new SmartRouterUsageCache({
        statePath: join(dir, "state.json"),
        homeOverride: dir,
        now: () => clock,
        probeUsage: async () => [
          {
            ...reportNoObserved,
            sourceId: "codex",
            _accountId: "acct-plus",
            _providerInstanceIds: ["codex-plus"],
          } as NormalizedUsageReport,
        ],
        readDisabledProviders: async () => new Set(),
        readProviderMetaResult: async () => ({
          readError: false,
          meta: [
            {
              id: "codex-plus",
              label: "Codex Plus",
              extendsProvider: "codex",
              baseFamily: "codex",
              enabled: true,
              isCustomProfile: true,
              billingMode: "subscription",
              hasApiKeyEnv: false,
              baseUrlHost: null,
              isolatedHomePath: codexHome,
              authStatus: "authenticated",
              accountLabel: "plus@example.com",
              familyDisabledOnHost: false,
            },
          ],
        }),
      });
      const cooldownStore = new CooldownStore(join(dir, "cooldowns.json"));
      const fakePaseo = {
        hosts: { list: async () => ({ self: { serverId: "host-self-1", label: "Local Host" }, hosts: [] }) },
        agents: { list: async () => ({ entries: [] }) },
        providers: {
          snapshot: async () => ({
            providers: [{ provider: "codex-plus", label: "Codex Plus", available: true, enabled: true }],
          }),
        },
      };
      const cfg = parseSmartRouterConfig({
        cluster: { maxCpuBusyPct: 100, minAvailableMemoryGiB: 0.5, minFreeDiskGiB: 1, maxRunningAgents: 8 },
        providerControls: {
          "codex-plus": { paused: false, billingMode: "auto", allowCreditsBurn: true, note: "" },
        },
      });
      try {
        await cache.refreshUsage(fakePaseo as never, { forceRefresh: true });
        const collector = new ClusterHealthCollector();
        const freshHealth = await collector.collectLocalHostHealth({
          paseo: fakePaseo as never,
          config: cfg,
          usageCache: cache,
          cooldownStore,
          refresh: true,
          nowMs: clock,
        });
        expect(freshHealth.availableProviders).toContain("codex-plus");

        // Positive control: once snapshot ages > 60s, exhausted credits slot is excluded again.
        clock += 65_000;
        const staleHealth = await collector.collectLocalHostHealth({
          paseo: fakePaseo as never,
          config: cfg,
          usageCache: cache,
          cooldownStore,
          refresh: true,
          nowMs: clock,
        });
        expect(staleHealth.availableProviders).not.toContain("codex-plus");
      } finally {
        cache.dispose();
        cooldownStore.dispose();
      }
    } finally {
      process.env.PATH = prevPath;
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("CL-6: disk changes invalidate admission immediately and provider edits invalidate the summary", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sr-cl6-"));
    const previousHome = process.env.PASEO_HOME;
    process.env.PASEO_HOME = dir;
    const trees = join(dir, "worktrees");
    try {
      await mkdir(trees);
      const epoch = new HostStateEpochTracker();
      const cache = new SmartRouterUsageCache({
        statePath: join(dir, "state.json"),
        homeOverride: dir,
        now: () => NOW,
        probeUsage: async () => [
          {
            sourceId: "codex",
            status: "available",
            planLabel: "plus",
            accountLabel: "plus@example.com",
            observedAt: new Date(NOW).toISOString(),
            windows: [
              { id: "5h", label: "5h", usedPct: 100, remainingPct: 0, resetsAt: new Date(NOW + 3600_000).toISOString(), durationSeconds: 18000 },
              { id: "weekly", label: "Weekly", usedPct: 100, remainingPct: 0, resetsAt: new Date(NOW + 86400_000).toISOString(), durationSeconds: 604800 },
            ],
            balances: [{ id: "credits", label: "Credits", remaining: 500, unit: "credits" }],
          },
        ],
        readDisabledProviders: async () => new Set(),
        readProviderMetaResult: async () => ({ readError: false, meta: [] }),
      });
      const cooldownStore = new CooldownStore(join(dir, "cooldowns.json"));
      const fakePaseo = {
        hosts: { list: async () => ({ self: { serverId: "host-self-2", label: "Host" }, hosts: [] }) },
        agents: { list: async () => ({ entries: [] }) },
        providers: {
          snapshot: async () => ({
            providers: [{ provider: "codex", label: "Codex", available: true, enabled: true }],
          }),
        },
      };
      try {
        await cache.refreshUsage(fakePaseo as never, { forceRefresh: true });
        const collector = new ClusterHealthCollector({ stateEpoch: epoch });
        const cfgAllow = parseSmartRouterConfig({
          providerControls: { codex: { paused: false, billingMode: "auto", allowCreditsBurn: true, note: "" } },
        });
        const cfgRevoked = parseSmartRouterConfig({
          providerControls: { codex: { paused: false, billingMode: "auto", allowCreditsBurn: false, note: "" } },
        });

        const sample = () => collector.collectClusterStatus({
          paseo: fakePaseo as never,
          config: cfgAllow,
          usageCache: cache,
          cooldownStore,
          refresh: false,
          nowMs: NOW,
          stateEpoch: epoch,
        });
        const first = await sample();
        expect(first.hosts[0]?.worktree?.status).toBe("ready");
        expect(first.stateEpoch).toBe(0);
        expect(first.hosts[0]?.availableProviders).toContain("codex");
        expect(collector.peekClusterStatus()?.stateEpoch).toBe(0);

        await rm(trees, { recursive: true });
        const detached = await sample();
        expect(detached.hosts[0]?.state).toBe("degraded");
        expect(detached.hosts[0]?.eligibleForOffload).toBe(false);
        expect(detached.recommendations.heavyNonClaude.recommendedServerId).toBeNull();
        await mkdir(trees);
        expect((await sample()).hosts[0]?.worktree?.status).toBe("ready");

        epoch.bump("settings_changed", "codex");
        expect(collector.peekClusterStatus()).toBeNull();
        const second = await collector.collectClusterStatus({
          paseo: fakePaseo as never,
          config: cfgRevoked,
          usageCache: cache,
          cooldownStore,
          refresh: false,
          nowMs: NOW + 1_000,
          stateEpoch: epoch,
        });
        expect(second.stateEpoch).toBe(1);
        expect(second.hosts[0]?.availableProviders).not.toContain("codex");
      } finally {
        cache.dispose();
        cooldownStore.dispose();
      }
    } finally {
      if (previousHome === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = previousHome;
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("live cluster admission", () => {
  const limits = parseSmartRouterConfig({ cluster: {
    enabled: true, maxRunningAgents: 2, maxCpuBusyPct: 75, minAvailableMemoryGiB: 4,
  } }).cluster;
  const inputs: Parameters<typeof assessHostCapacity>[1] = {
    cpuCores: 12, cpuBusyPct: 46, availableMemoryGiB: 9.2, freeDiskGiB: 85,
    runningAgents: 3, memoryPressure: false,
    worktree: { status: "ready", freeDiskGiB: 80 },
  };
  const builds = (cpu: number) => summarizeProcesses([
    "11 1 0.2 4096 Runner.Worker",
    "12 11 0.0 4096 xcodebuild archive",
    `13 12 ${cpu} 1048576 swift-frontend`,
    "14 1 0.0 4000 " + "x".repeat(5000),
  ].join("\n"), ["Runner\\.Worker", "xcodebuild.*archive"]);
  const makeHost = (id: string, sample = inputs, processes = builds(70)) => {
    const capacity = assessHostCapacity(limits, sample, processes);
    return hostHealthSnapshotSchema.parse({
      ...sample, ...capacity, serverId: id, label: id, online: true, sampledAt: new Date().toISOString(),
      isSelf: id === "local", hostRole: id === "local" ? "interactive" : "compute",
      maxRunningAgents: limits.maxRunningAgents, availableProviders: ["codex"],
      busyProcessMatches: processes.matches, eligibleForOffload: true,
    });
  };
  const route = (hosts: ReturnType<typeof makeHost>[]) => recommendClusterHost({
    hosts, selfServerId: "local", workload: "heavy_non_claude",
  }).recommendedServerId;

  test("idle CI and extra agents can offload, busy descendants and host pressure back off independently", () => {
    const local = makeHost("local");
    const compute = makeHost("peer");
    expect(compute.busyProcessMatches).toContain("Runner\\.Worker");
    expect(compute.headroom?.processCpuCores).toBeCloseTo(0.7, 1);
    expect(compute.headroom?.processRssGiB).toBeCloseTo(1, 1);
    expect(compute.headroom?.cpuCores).toBeGreaterThan(3);
    expect(compute.headroom?.memoryGiB).toBeGreaterThan(5);
    expect(route([local, compute])).toBe("peer");
    for (const missing of [
      summarizeProcesses("", ["build"]),
      summarizeProcesses("11 1 950.0 4096 worker", ["(a+)+$"]),
    ]) {
      const peer = makeHost("peer", inputs, missing);
      expect(peer.state).toBe("degraded");
      expect(route([local, peer])).toBe("local");
    }
    const clear = summarizeProcesses("11 1 0.0 4096 editor", ["build"]);
    expect(route([local, makeHost("peer", inputs, clear)])).toBe("peer");
    for (const busy of [
      makeHost("peer", inputs, builds(960)),
      makeHost("peer", { ...inputs, cpuBusyPct: 97 }),
      makeHost("peer", { ...inputs, availableMemoryGiB: 1 }),
      makeHost("peer", { ...inputs, memoryPressure: true }),
      makeHost("peer", { ...inputs, worktree: { status: "ready", freeDiskGiB: 0 } }),
    ]) {
      expect(busy.state).toBe("resource_pressure");
      expect(route([local, busy])).toBe("local");
      expect(route([busy])).toBeNull();
    }
    expect(route([local, compute])).toBe("peer");
  });

  test("a broken link, non-directory, unwritable root or writable mount stub cannot attract a task", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "sr-volumes-")));
    const volumes = join(root, "volumes");
    const target = join(volumes, "disk", "trees");
    const link = join(root, "worktrees");
    const other = makeHost("peer");
    const sample = async () => makeHost("local", { ...inputs, worktree: await probeWorktree(link, volumes) });
    try {
      await symlink(target, link);
      const absent = await sample();
      await mkdir(target, { recursive: true });
      const stub = await sample();
      expect(route([stub, other])).toBe("peer");
      expect(stub.worktree?.status).toBe("unmounted");
      await rm(link);
      await writeFile(link, "file");
      const file = await sample();
      for (const broken of [absent, stub, file]) {
        expect(broken.state).toBe("degraded");
        expect(route([broken])).toBeNull();
        expect(recommendClusterHost({
          hosts: [broken, other], selfServerId: "local", workload: "lightweight",
        }).recommendedServerId).toBe("peer");
      }
      await rm(link);
      await mkdir(link);
      if (process.getuid?.() !== 0) {
        await chmod(link, 0o500);
        expect(route([await sample()])).toBeNull();
        await chmod(link, 0o700);
      }
      expect(route([await sample()])).toBe("local");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("E11: remote listProjects sync sanitizes oversized fields, deduplicates, caps at 256, and preserves cache on malformed payload", async () => {
    const home = await mkdtemp(join(tmpdir(), "sr-e11-projects-"));
    const socket = join(home, "owner.sock");
    const prevHome = process.env.PASEO_HOME;
    process.env.PASEO_HOME = home;
    let remoteProjects: unknown = [];
    const server = Bun.serve({
      unix: socket,
      fetch(req, srv) {
        if (!srv.upgrade(req)) return new Response(null, { status: 426 });
      },
      websocket: {
        message(ws, raw) {
          const frame = JSON.parse(String(raw));
          const send = (type: string, payload: object) =>
            ws.send(JSON.stringify({ type: "session", message: { type, payload } }));
          if (frame.type === "hello") {
            send("status", {
              status: "server_info",
              serverId: "srv_local_e11",
              features: { projectlessWorkspaces: true, connectedHosts: true },
            });
            return;
          }
          const msg = frame.message;
          if (!msg) return;
          if (msg.type === "hosts.route.open.request") {
            send("hosts.route.open.response", {
              requestId: msg.requestId,
              routeId: "route_e11",
            });
            return;
          }
          if (msg.type === "hosts.route.frame.request" && typeof msg.data === "string") {
            const inner = JSON.parse(msg.data);
            const sendInner = (type: string, payload: object) =>
              send("hosts.route.frame", {
                subscriptionId: msg.routeId,
                data: JSON.stringify({ type: "session", message: { type, payload } }),
                binary: false,
              });
            if (inner.type === "hello") {
              sendInner("status", {
                status: "server_info",
                serverId: "srv_peer_e11",
                features: { projectlessWorkspaces: true },
              });
            } else if (inner.message?.type === "project.list.request") {
              sendInner("project.list.response", {
                requestId: inner.message.requestId,
                projects: remoteProjects,
              });
            }
          }
        },
      },
    });
    try {
      await writeFile(
        join(home, "paseo.pid"),
        JSON.stringify({ pid: process.pid, serverId: "srv_local_e11", ownerEndpoint: socket }),
      );
      await mkdir(join(home, "projects"), { recursive: true, mode: 0o700 });
      await writeFile(
        join(home, "projects", "projects.json"),
        JSON.stringify([
          { projectId: "local_ok", rootPath: "/opt/local/ok" },
          { projectId: "x".repeat(129), rootPath: "/opt/local/long-id" },
          { projectId: "local_long_path", rootPath: "/" + "a".repeat(1025) },
        ]),
      );
      const localSnap = await readLocalHostProjectsSnapshot("srv_local_e11", Date.parse("2027-01-02T00:00:00Z"), home);
      expect(localSnap.projects).toEqual([{ projectId: "local_ok", rootPath: "/opt/local/ok" }]);

      const collector = new ClusterHealthCollector();
      const cachePath = join(home, "plugin-data", "paseo-smart-router", "cluster-projects.json");
      let clock = Date.parse("2027-01-02T00:00:00Z");

      // 1) Failure-path repro: >256 entries + duplicates must keep first 256 unique entries instead of wiping 100%.
      remoteProjects = [
        { projectId: "p0", projectRootPath: "/opt/proj/0" },
        { projectId: "p0", projectRootPath: "/opt/proj/dup-ignored" },
        ...Array.from({ length: 260 }, (_, i) => ({
          projectId: `p${i + 1}`,
          projectRootPath: `/opt/proj/${i + 1}`,
        })),
      ];
      await collector.syncClusterProjectsCache({
        selfServerId: "srv_local_e11",
        peers: [{ serverId: "srv_peer_e11" }],
        nowMs: clock,
        paseoHome: home,
      });
      const cached256 = JSON.parse(await readFile(cachePath, "utf8"));
      expect((await stat(cachePath)).mode & 0o777).toBe(0o600);
      expect(Object.keys(cached256.hosts.srv_peer_e11.projects)).toHaveLength(256);
      expect(cached256.hosts.srv_peer_e11.projects.p0).toBe("/opt/proj/0");
      expect(cached256.hosts.srv_peer_e11.projects.p255).toBe("/opt/proj/255");
      expect(cached256.hosts.srv_peer_e11.projects.p256).toBeUndefined();

      // 2) Failure-path repro: oversized projectId (>128) or rootPath (>1024) must be filtered per-entry, not drop valid peers.
      clock += 60_000;
      remoteProjects = [
        { projectId: "ok_a", projectRootPath: "/opt/ok/a" },
        { projectId: "id_" + "z".repeat(126), projectRootPath: "/opt/oversized-id" },
        { projectId: "oversized_path", projectRootPath: "/" + "p".repeat(1024) },
        { projectId: "rel_path", projectRootPath: "relative/path" },
        { projectId: "archived_proj", projectRootPath: "/opt/archived", archivedAt: "2027-01-01T00:00:00Z" },
        { projectId: "ok_b", projectRootPath: "/opt/ok/b" },
      ];
      await collector.syncClusterProjectsCache({
        selfServerId: "srv_local_e11",
        peers: [{ serverId: "srv_peer_e11" }],
        nowMs: clock,
        paseoHome: home,
      });
      const cachedFiltered = JSON.parse(await readFile(cachePath, "utf8"));
      expect(cachedFiltered.hosts.srv_peer_e11.projects).toEqual({
        ok_a: "/opt/ok/a",
        ok_b: "/opt/ok/b",
      });

      // 3) Malformed non-array projects payload must preserve prior cached peer projects instead of wiping to {}.
      clock += 60_000;
      remoteProjects = null;
      await collector.syncClusterProjectsCache({
        selfServerId: "srv_local_e11",
        peers: [{ serverId: "srv_peer_e11" }],
        nowMs: clock,
        paseoHome: home,
      });
      const cachedAfterMalformed = JSON.parse(await readFile(cachePath, "utf8"));
      expect(cachedAfterMalformed.hosts.srv_peer_e11.projects).toEqual({
        ok_a: "/opt/ok/a",
        ok_b: "/opt/ok/b",
      });

      // 4) Normal-path control: valid entries + relative entry sync cleanly.
      clock += 60_000;
      remoteProjects = [
        { projectId: "ctrl_1", projectRootPath: "/opt/ctrl/1" },
        { projectId: "ctrl_rel", projectRootPath: "not/absolute" },
        { projectId: "ctrl_2", projectRootPath: "/opt/ctrl/2" },
      ];
      await collector.syncClusterProjectsCache({
        selfServerId: "srv_local_e11",
        peers: [{ serverId: "srv_peer_e11" }],
        nowMs: clock,
        paseoHome: home,
      });
      const cachedControl = JSON.parse(await readFile(cachePath, "utf8"));
      expect(cachedControl.hosts.srv_peer_e11.projects).toEqual({
        ctrl_1: "/opt/ctrl/1",
        ctrl_2: "/opt/ctrl/2",
      });
    } finally {
      server.stop(true);
      if (prevHome === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = prevHome;
      await rm(home, { recursive: true, force: true });
    }
  });
});
