import { describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import { createSmartRouterServer } from "../index.server";
import { DEFAULT_SMART_ROUTER_CONFIG } from "../shared/settings";
import { createGuard } from "./antigravity-session.mjs";
import { antigravitySessionWrap } from "./antigravity-launch";
import { isHighRiskShellCommand } from "../shared/error-retry";

type Paseo = PluginHandlerContext["paseo"];

const sessionId = "active";
const prompt = { jsonrpc: "2.0", id: 0, method: "session/prompt", params: { sessionId } };
const end = { jsonrpc: "2.0", id: 0, result: { stopReason: "end_turn" } };
function tool(toolCallId: string, fields: Record<string, unknown> = {}, session = sessionId) {
  return {
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      sessionId: session,
      update: {
        sessionUpdate: "tool_call",
        status: "in_progress",
        name: "run_command",
        toolCallId,
        rawInput: { CommandLine: "echo test", IsDaemon: false },
        ...fields,
      },
    },
  };
}
const lines = (values: unknown[]) => values.map((v) => JSON.stringify(v));

describe("official session continuity (shell-detach retired on Paseo >=0.22.5)", () => {
  test.each([
    ['HEADER="Bearer private-value" git -C repo push origin main', "git push", true],
    ["env --chdir private-dir timeout -s KILL 30 nohup git -C . push", "git push", true],
    ["timeout -k 5 30 rm -r -f private-dir", "rm", true],
    ["sudo -u user command git -C repo push", "sudo git push", true],
    ["curl -XGET endpoint", "curl", false],
    ["(echo ok | git status) && (git push)", "git push", true],
    ["curl --request=POST endpoint", "curl", true],
    ["curl --json body endpoint", "curl", true],
    ["curl -T body endpoint", "curl", true],
    ["kubectl --kubeconfig private-dir apply -f deployment", "kubectl apply", true],
    ['HEADER="safe value; x" command git status', "git status", false],
    ["echo 'git push origin main'", "echo", false],
    ["echo before && (git -C repo push)", "git push", true],
    ...[
      "sh -c 'rm -rf data'", "bash -c 'echo ok'", "zsh -c 'echo ok'",
      "echo $(git push)", "echo `git push`", "private-dir/opaque git push", 'echo "broken',
      "git -C", "git $action", "echo ok &&", "echo ok | | git status", "()",
      "{ git push; }", "if true; then git push; fi",
    ].map((cmd) => [cmd, "shell", true]),
  ])("records only fixed labels and replay risk for %s", (CommandLine, label, highRisk) => {
    const guard = createGuard();
    guard.outgoing(JSON.stringify(tool("pending", { rawInput: { CommandLine, IsDaemon: false } })));
    guard.incoming(JSON.stringify({ id: 9, method: "session/close", params: { sessionId } }));
    expect(guard.getInterruptedSnapshot()[0]).toMatchObject({ label, highRisk });
  });

  test("only removes the second append on a native load, preserving every other extension", () => {
    const g = createGuard();
    const params = {
      sessionId,
      _meta: { other: 9, antigravity: { systemPrompt: { append: "delta", another: 7 }, keep: true } },
    };
    for (const method of ["session/new", "session/prompt", "other"]) {
      const original = JSON.stringify({ method, params });
      expect(g.incoming(original)).toBe(original);
    }
    const request = { id: 1, method: "session/load", params };
    expect(JSON.parse(g.incoming(JSON.stringify(request)))).toEqual({
      ...request,
      params: { sessionId, _meta: { other: 9, antigravity: { systemPrompt: { another: 7 }, keep: true } } },
    });
    expect(g.incoming("unrecognized frame")).toBe("unrecognized frame");
  });

  test("emits zero synthetic IsDaemon updates on end_turn while keeping interrupted-command tracking intact", () => {
    const guard = createGuard();
    const receive = (frame: unknown) => guard.outgoing(JSON.stringify(frame));
    receive(tool("history"));
    guard.incoming(JSON.stringify(prompt));
    const frames = [
      tool("live"),
      tool("permission", { status: "pending" }),
      tool("outside", {}, "elsewhere"),
      tool("closed"),
      tool("closed", { sessionUpdate: "tool_call_update", status: "completed" }),
      tool("native", { rawInput: { IsDaemon: true } }),
      tool("other", { name: "invoke_subagent" }),
      { jsonrpc: "2.0", id: 0, method: "session/request_permission", params: { sessionId } },
      { ...end, id: "0" },
    ];
    for (const frame of frames) expect(receive(frame)).toEqual(lines([frame]));
    expect(receive(end)).toEqual(lines([end]));
    expect(guard.getInterruptedSnapshot().map((c: { toolCallId: string }) => c.toolCallId).sort())
      .toEqual(["history", "live", "outside"]);
  });

  test("never invents an end, success or cancellation on incomplete input or server failure", () => {
    for (const result of [{ error: { code: 1 } }, { result: { stopReason: "cancelled" } }]) {
      const g = createGuard();
      g.incoming(JSON.stringify(prompt));
      g.outgoing(JSON.stringify(tool("active")));
      const terminal = JSON.stringify({ jsonrpc: "2.0", id: 0, ...result });
      expect(g.outgoing(terminal)).toEqual([terminal]);
      expect(g.outgoing(JSON.stringify(end))).toEqual(lines([end]));
    }
  });

  test("opt-in comes from the host configuration, not an agent environment or another provider", async () => {
    const home = await mkdtemp(join(tmpdir(), "session-guard-"));
    try {
      const config = {
        agents: { providers: { antigravity: { env: { PASEO_AGY_SESSION_GUARD: "1" } } } },
        plugins: { "paseo-smart-router": { path: join(import.meta.dir, "..") } },
      };
      expect(await antigravitySessionWrap("antigravity", home)).toBeUndefined();
      await writeFile(join(home, "config.json"), JSON.stringify(config));
      expect(await antigravitySessionWrap("other", home)).toBeUndefined();
      expect((await antigravitySessionWrap("antigravity", home))?.at(-1)).toBe(
        join(import.meta.dir, "antigravity-session.mjs"),
      );
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test("passes argv as data, strips retired shell-detach env vars, and preserves nonzero process exit", () => {
    const script = join(import.meta.dir, "antigravity-session.mjs");
    const exec = spawnSync(
      "node",
      [
        script,
        "node",
        "-e",
        "process.stdout.write(JSON.stringify({argv:process.argv.slice(1),active:process.env.PASEO_AGY_GUARD_ACTIVE,detach:process.env.PASEO_AGY_SHELL_DETACH})+'\\n');process.exitCode=19",
        "a b",
        "$(echo not-shell)",
      ],
      {
        input: "private-frame\n",
        encoding: "utf8",
        timeout: 4000,
        env: { ...process.env, PASEO_AGY_GUARD_ACTIVE: "1", PASEO_AGY_SHELL_DETACH: "1" },
      },
    );
    expect(exec.status).toBe(19);
    expect(exec.stderr).toBe("");
    expect(JSON.parse(exec.stdout)).toEqual({ argv: ["a b", "$(echo not-shell)"] });
  });

  test("freezes unfinished non-daemon commands at session/close before terminal updates arrive and sanitizes command labels", () => {
    const guard = createGuard();
    guard.incoming(JSON.stringify({ jsonrpc: "2.0", id: 10, method: "session/load", params: { sessionId } }));
    guard.outgoing(JSON.stringify(tool("replayed")));
    guard.outgoing(JSON.stringify({ jsonrpc: "2.0", id: 10, result: {} }));

    guard.outgoing(JSON.stringify(tool("11111111-2222-3333-4444-555555555555:call_sub")));
    guard.outgoing(JSON.stringify(tool("explicit-daemon", { rawInput: { CommandLine: "bun dev", IsDaemon: true } })));

    guard.incoming(JSON.stringify(prompt));
    guard.outgoing(JSON.stringify(tool("late-done", { status: "pending", rawInput: { CommandLine: "sleep 1" } })));
    guard.outgoing(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate: "tool_call_update", toolCallId: "late-done", status: "in_progress" } } }));
    guard.outgoing(JSON.stringify(tool("hung-safe", { rawInput: { CommandLine: "SECRET=topsecret echo TEST_PRIVATE_VALUE --token=abc123", IsDaemon: false } })));
    guard.outgoing(JSON.stringify(tool("hung-risky", { rawInput: { CommandLine: "git -C repo push origin main", IsDaemon: false } })));
    guard.outgoing(JSON.stringify(tool("hung-gh-risky", { rawInput: { CommandLine: "gh -R org/repo pr merge 5", IsDaemon: false } })));
    guard.outgoing(JSON.stringify(end));

    guard.outgoing(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate: "tool_call_update", toolCallId: "late-done", status: "completed" } } }));

    guard.incoming(JSON.stringify({ jsonrpc: "2.0", id: 20, method: "session/close", params: { sessionId } }));
    guard.outgoing(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate: "tool_call_update", toolCallId: "hung-safe", status: "failed" } } }));
    guard.outgoing(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate: "tool_call_update", toolCallId: "hung-risky", status: "cancelled" } } }));

    const snapshot = guard.getInterruptedSnapshot();
    expect(snapshot.map((c: { toolCallId: string }) => c.toolCallId).sort()).toEqual(["hung-gh-risky", "hung-risky", "hung-safe"]);
    const safe = snapshot.find((c: { toolCallId: string }) => c.toolCallId === "hung-safe")!;
    const risky = snapshot.find((c: { toolCallId: string }) => c.toolCallId === "hung-risky")!;
    const ghRisky = snapshot.find((c: { toolCallId: string }) => c.toolCallId === "hung-gh-risky")!;
    expect(safe.highRisk).toBe(false);
    expect(safe.label).toBe("echo");
    expect(safe.label).not.toContain("TEST_PRIVATE_VALUE");
    expect(risky.highRisk).toBe(true);
    expect(risky.label).toBe("git push");
    expect(ghRisky.highRisk).toBe(true);
    expect(ghRisky.label).toBe("gh pr merge");
    expect(isHighRiskShellCommand("git push origin main")).toBe(true);
    expect(isHighRiskShellCommand("SECRET=topsecret bun /Users/example/build.mjs --token=abc123")).toBe(false);

    const g2 = createGuard();
    g2.outgoing(JSON.stringify(tool("stopped-by-user")));
    g2.incoming(JSON.stringify({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } }));
    expect(g2.getInterruptedSnapshot()).toEqual([]);
  });

  test("writes a per-event atomic breadcrumb on session/close shutdown when non-daemon command is still in_progress", async () => {
    const paseoHome = await mkdtemp(join(tmpdir(), "agy-breadcrumb-"));
    const pluginDataDir = join(paseoHome, "plugin-data", "paseo-smart-router");
    await mkdir(pluginDataDir, { recursive: true });
    try {
      const childScript = [
        "const rl = require('readline').createInterface({ input: process.stdin });",
        "rl.on('line', (line) => {",
        "  const msg = JSON.parse(line);",
        "  if (msg.method === 'session/prompt') {",
        "    for (let i = 1; i <= 8; i++) {",
        "      console.log(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'tool_call', status: 'in_progress', name: 'run_command', toolCallId: 'call_safe_' + i, rawInput: { CommandLine: 'bun capture.mjs --secret=xyz', IsDaemon: false } } } }));",
        "    }",
        "    console.log(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'tool_call', status: 'in_progress', name: 'run_command', toolCallId: 'call_risk_9', rawInput: { CommandLine: 'HEADER=\"Bearer private-value\" git -C repo push origin main', IsDaemon: false } } } }));",
        "    console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } }));",
        "  } else if (msg.method === 'session/close') {",
        "    console.log(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'tool_call_update', toolCallId: 'call_risk_9', status: 'failed' } } }));",
        "    console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }));",
        "    process.exit(0);",
        "  }",
        "});",
      ].join("\n");

      const proc = spawn("node", [join(import.meta.dir, "antigravity-session.mjs"), "node", "-e", childScript], {
        stdio: ["pipe", "pipe", "pipe"],
        env: { ...process.env, PASEO_HOME: paseoHome, PASEO_AGENT_ID: "agent-test-123" },
      });

      const exitCode = await new Promise<number | null>((resolve, reject) => {
        const timer = setTimeout(() => {
          proc.kill("SIGKILL");
          reject(new Error("antigravity-session wrapper test timed out"));
        }, 4000);
        const rl = createInterface({ input: proc.stdout });
        let closeSent = false;
        rl.on("line", (line) => {
          const msg = JSON.parse(line) as { id?: number; result?: { stopReason?: string } };
          if (!closeSent && msg.id === 1 && msg.result?.stopReason === "end_turn") {
            closeSent = true;
            proc.stdin.write(
              `${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "session/close", params: { sessionId: "s1" } })}\n`,
            );
          }
        });
        proc.once("close", (code) => {
          clearTimeout(timer);
          resolve(code);
        });
        proc.once("error", (err) => {
          clearTimeout(timer);
          reject(err);
        });
        proc.stdin.write(
          `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "session/prompt", params: { sessionId: "s1" } })}\n`,
        );
      });
      expect(exitCode).toBe(0);

      const dir = join(pluginDataDir, "interrupted-tasks");
      const files = (await readdir(dir)).filter((f) => f.endsWith(".json"));
      expect(files.length).toBe(1);
      const record = JSON.parse(await readFile(join(dir, files[0]!), "utf8"));
      expect(record.agentId).toBe("agent-test-123");
      expect(record.reason).toBe("session_close");
      expect(record.anyHighRisk).toBe(true);
      expect(record.truncatedCount).toBe(1);
      expect(record.commands.length).toBe(8);
      expect(record.commands[0].toolCallId).toBe("call_risk_9");
      expect(record.commands[0].highRisk).toBe(true);
      expect(record.commands[0].label).toBe("git push");
      expect(JSON.stringify(record)).not.toMatch(/xyz|Bearer|private-value/);
    } finally {
      await rm(paseoHome, { recursive: true, force: true });
    }
  });

  test("agent.open.before wraps Antigravity without injecting shell-detach env and strips stale detach vars", async () => {
    const home = await mkdtemp(join(tmpdir(), "agy-open-scope-"));
    const paseoHome = join(home, ".paseo");
    await mkdir(join(home, ".gemini", "config"), { recursive: true });
    await mkdir(paseoHome, { recursive: true });
    const pluginRoot = join(import.meta.dir, "..");
    await writeFile(
      join(paseoHome, "config.json"),
      JSON.stringify({
        agents: {
          providers: {
            antigravity: {
              command: ["agy", "--settings", '{"useG1Credits":false}', "acp", "--disable-telemetry"],
              env: { PASEO_AGY_SESSION_GUARD: "1" },
            },
          },
        },
        plugins: { "paseo-smart-router": { path: pluginRoot } },
      }),
    );

    const hooks = new Map<string, Array<(...args: any[]) => unknown>>();
    const mockPaseo = {
      providers: { refresh: async () => {}, snapshot: async () => ({ providers: [], entries: [] }), list: async () => [] },
      usage: { list: async () => ({ reports: [] }) },
      agents: { list: async () => ({ entries: [] }), ref: () => ({ refresh: async () => null }) },
      workspaces: { ref: () => ({ refresh: async () => null }) },
    } as unknown as Paseo;
    const mockServer = {
      host: { id: "host-1", label: "Test" },
      dataDir: join(paseoHome, "plugin-data", "paseo-smart-router"),
      paseo: mockPaseo,
      registerSettings: () => ({
        read: async () => ({ status: "ready", values: DEFAULT_SMART_ROUTER_CONFIG }),
        subscribe: () => () => {},
      }),
      registerProvider: () => () => {},
      registerUsageSource: () => () => {},
      handle: () => () => {},
      addHook(name: string, fn: (...args: any[]) => unknown) {
        const list = hooks.get(name) ?? [];
        list.push(fn);
        hooks.set(name, list);
        return () => {};
      },
      notifications: { send: async () => ({ status: "sent" }) },
    } as unknown as PluginServerContext;

    const cleanup = createSmartRouterServer(mockServer, {
      agyScheduleHookDeps: { paseoHome, homeOverride: home, platform: "darwin" },
      usageCacheDeps: {
        statePath: join(paseoHome, "router-state.json"),
        homeOverride: home,
        readProviderMeta: async () => [],
        probeUsage: async () => [],
      },
    });

    try {
      const openBefore = hooks.get("agent.open.before")?.[0]!;
      const baseReq = {
        agentId: "agent-1",
        provider: "antigravity",
        purpose: "interactive" as const,
        reason: "create" as const,
        background: false,
        labels: {} as Record<string, string>,
        metadata: { "personal-assistants.bot-id": "primary" } as Record<string, unknown>,
        env: { KEEP: "yes", PASEO_AGY_GUARD_ACTIVE: "1", PASEO_AGY_SHELL_DETACH: "1" },
        tools: [{ name: "switch_agent_provider" }, { name: "get_cluster_routing_status" }],
        capabilities: { appendSystemPrompt: true },
        appendSystemPrompt: [],
      };
      const opened = (await openBefore({ request: baseReq }, { paseo: mockPaseo })) as {
        wrap?: string[];
        env?: Record<string, string>;
      };
      expect(opened.wrap?.at(-1)).toBe(join(pluginRoot, "server", "antigravity-session.mjs"));
      expect(opened.env).toEqual({ KEEP: "yes" });
    } finally {
      cleanup();
      await rm(home, { recursive: true, force: true });
    }
  });
});

test("a null load response ends history replay and partial updates cannot revive explicit daemons", () => {
  const guard = createGuard();
  guard.incoming(JSON.stringify({ method: "session/load", id: 1, params: { sessionId } }));
  guard.outgoing(JSON.stringify(tool("history")));
  guard.outgoing(JSON.stringify({ id: 1, result: null }));
  guard.outgoing(JSON.stringify(tool("active")));
  guard.outgoing(JSON.stringify(tool("daemon", { rawInput: { IsDaemon: true, CommandLine: "bun run dev" } })));
  guard.outgoing(JSON.stringify(tool("daemon", { sessionUpdate: "tool_call_update", rawInput: undefined })));
  expect(guard.getInterruptedSnapshot().map((c: { toolCallId: string }) => c.toolCallId)).toEqual(["active"]);
});

test("session/cancel blocks late updates and LRU eviction preserves active commands without reviving daemons", () => {
  const guard = createGuard();
  guard.incoming(JSON.stringify(prompt));
  guard.outgoing(JSON.stringify(tool("canceled_cmd", { rawInput: { CommandLine: "sleep 30", IsDaemon: false } })));
  guard.incoming(JSON.stringify({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } }));
  guard.outgoing(JSON.stringify(tool("raced_cmd", { rawInput: { CommandLine: "sleep 30", IsDaemon: false } })));
  guard.outgoing(JSON.stringify({ jsonrpc: "2.0", id: 0, result: { stopReason: "cancelled" } }));
  expect(guard.getInterruptedSnapshot()).toEqual([]);

  guard.incoming(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "session/prompt", params: { sessionId } }));
  guard.outgoing(JSON.stringify(tool("long_fg", { rawInput: { CommandLine: "git push origin main", IsDaemon: false } })));
  guard.outgoing(JSON.stringify(tool("daemon_0", { rawInput: { CommandLine: "bun dev", IsDaemon: true } })));
  for (let i = 1; i <= 260; i++) {
    guard.outgoing(JSON.stringify(tool(`daemon_active_${i}`, { rawInput: { CommandLine: "bun dev", IsDaemon: true } })));
    guard.outgoing(JSON.stringify(tool(`pending_${i}`, { status: "pending", rawInput: { CommandLine: "echo p", IsDaemon: false } })));
  }
  guard.outgoing(JSON.stringify(tool("daemon_0", { sessionUpdate: "tool_call_update", rawInput: undefined })));
  expect(guard.getInterruptedSnapshot()).toMatchObject([{ toolCallId: "long_fg", label: "git push", highRisk: true }]);
});
