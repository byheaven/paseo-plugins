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
import {
  PASEO_AGY_GUARD_ACTIVE_ENV,
  PASEO_AGY_SHELL_DETACH_ENV,
  antigravitySessionWrap,
  shouldEnableAntigravityShellDetach,
} from "./antigravity-launch";
import { isHighRiskShellCommand } from "../shared/error-retry";

type Paseo = PluginHandlerContext["paseo"];

const sessionId = "active";
const prompt = { jsonrpc: "2.0", id: 0, method: "session/prompt", params: { sessionId } };
const end = { jsonrpc: "2.0", id: 0, result: { stopReason: "end_turn" } };
function tool(toolCallId: string, fields: Record<string, unknown> = {}, session = sessionId) {
  return { jsonrpc: "2.0", method: "session/update", params: { sessionId: session, update: {
    sessionUpdate: "tool_call", status: "in_progress", name: "run_command", toolCallId,
    rawInput: { CommandLine: "echo test", IsDaemon: false }, ...fields,
  } } };
}
const lines = (values: unknown[]) => values.map(v => JSON.stringify(v));
describe("official session continuity", () => {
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
    ...["sh -c 'rm -rf data'", "bash -c 'echo ok'", "zsh -c 'echo ok'",
        "echo $(git push)", "echo `git push`", "private-dir/opaque git push", 'echo "broken',
        "git -C", "git $action", "echo ok &&", "echo ok | | git status", "()",
        "{ git push; }", "if true; then git push; fi"].map(cmd => [cmd, "shell", true]),
  ])("records only fixed labels and replay risk for %s", (CommandLine, label, highRisk) => {
    const guard = createGuard();
    guard.outgoing(JSON.stringify(tool("pending", { rawInput: { CommandLine, IsDaemon: false } })));
    guard.incoming(JSON.stringify({ id: 9, method: "session/close", params: { sessionId } }));
    expect(guard.getInterruptedSnapshot()[0]).toMatchObject({ label, highRisk });
  });

  test("only removes the second append on a native load, preserving every other extension", () => {
    const g = createGuard();
    const params = { sessionId, _meta: { other: 9, antigravity: { systemPrompt: { append: "delta", another: 7 }, keep: true } } };
    for (const method of ["session/new", "session/prompt", "other"]) {
      const original = JSON.stringify({ method, params });
      expect(g.incoming(original)).toBe(original);
    }
    const request = { id: 1, method: "session/load", params };
    expect(JSON.parse(g.incoming(JSON.stringify(request)))).toEqual({
      ...request, params: { sessionId, _meta: { other: 9, antigravity: { systemPrompt: { another: 7 }, keep: true } } },
    });
    expect(g.incoming("unrecognized frame")).toBe("unrecognized frame");
  });

  test("keeps the genuine prompt open until end_turn when shellDetach is enabled, leaving permissions, subagents and completed tools alone", () => {
    const guard = createGuard({ shellDetach: true });
    const receive = (frame: unknown) => guard.outgoing(JSON.stringify(frame));
    receive(tool("history"));
    guard.incoming(JSON.stringify(prompt));
    const frames = [
      tool("live"), tool("permission", { status: "pending" }), tool("outside", {}, "elsewhere"),
      tool("closed"), tool("closed", { sessionUpdate: "tool_call_update", status: "completed" }),
      tool("native", { rawInput: { IsDaemon: true } }), tool("other", { name: "invoke_subagent" }),
      { jsonrpc: "2.0", id: 0, method: "session/request_permission", params: { sessionId } },
      { ...end, id: "0" },
    ];
    for (const frame of frames) expect(receive(frame)).toEqual(lines([frame]));
    const result = receive(end);
    expect(result.length).toBe(2);
    expect(JSON.parse(result[0]).params).toEqual({ sessionId, update: {
      sessionUpdate: "tool_call_update", toolCallId: "live", rawInput: { CommandLine: "echo test", IsDaemon: true },
    } });
    expect(result[1]).toBe(JSON.stringify(end));
    expect(receive(end)).toEqual(lines([end]));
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
      const config = { agents: { providers: { antigravity: { env: { PASEO_AGY_SESSION_GUARD: "1" } } } },
        plugins: { "paseo-smart-router": { path: join(import.meta.dir, "..") } } };
      expect(await antigravitySessionWrap("antigravity", home)).toBeUndefined();
      await writeFile(join(home, "config.json"), JSON.stringify(config));
      expect(await antigravitySessionWrap("other", home)).toBeUndefined();
      expect((await antigravitySessionWrap("antigravity", home))?.at(-1)).toBe(join(import.meta.dir, "antigravity-session.mjs"));
    } finally { await rm(home, { recursive: true, force: true }); }
  });

  test("passes argv as data and preserves nonzero process exit without logging protocol input", () => {
    const exec = spawnSync("node", [join(import.meta.dir, "antigravity-session.mjs"), "node", "-e",
      "process.stdout.write(JSON.stringify(process.argv.slice(1))+'\\n');process.exitCode=19", "a b", "$(echo not-shell)"],
      { input: "private-frame\n", encoding: "utf8", timeout: 4000 });
    expect(exec.status).toBe(19);
    expect(exec.stderr).toBe("");
    expect(JSON.parse(exec.stdout)).toEqual(["a b", "$(echo not-shell)"]);
  });

  test("freezes unfinished non-daemon commands at session/close before terminal updates arrive, ignores load replay/subagents/daemons/cancel, and sanitizes command labels", () => {
    const guard = createGuard();
    // 1. session/load replay must not pollute activeCommands
    guard.incoming(JSON.stringify({ jsonrpc: "2.0", id: 10, method: "session/load", params: { sessionId } }));
    guard.outgoing(JSON.stringify(tool("replayed")));
    guard.outgoing(JSON.stringify({ jsonrpc: "2.0", id: 10, result: {} }));

    // 2. Relayed subagent call (<uuid>:<call>) and explicit daemon must be ignored
    guard.outgoing(JSON.stringify(tool("11111111-2222-3333-4444-555555555555:call_sub")));
    guard.outgoing(JSON.stringify(tool("explicit-daemon", { rawInput: { CommandLine: "bun dev", IsDaemon: true } })));

    // 3. Sparse pending -> in_progress -> late completed after end_turn clears cleanly
    guard.incoming(JSON.stringify(prompt));
    guard.outgoing(JSON.stringify(tool("late-done", { status: "pending", rawInput: { CommandLine: "sleep 1" } })));
    guard.outgoing(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate: "tool_call_update", toolCallId: "late-done", status: "in_progress" } } }));
    guard.outgoing(JSON.stringify(tool("hung-safe", { rawInput: { CommandLine: "SECRET=topsecret echo TEST_PRIVATE_VALUE --token=abc123", IsDaemon: false } })));
    guard.outgoing(JSON.stringify(tool("hung-risky", { rawInput: { CommandLine: "git -C repo push origin main", IsDaemon: false } })));
    guard.outgoing(JSON.stringify(tool("hung-gh-risky", { rawInput: { CommandLine: "gh -R org/repo pr merge 5", IsDaemon: false } })));
    guard.outgoing(JSON.stringify(end));

    // After end_turn (prompts.size === 0), late completion must STILL clear late-done
    guard.outgoing(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate: "tool_call_update", toolCallId: "late-done", status: "completed" } } }));

    // H1: session/close freezes unfinished commands BEFORE agy emits cancel/failed frames during shutdown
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
    expect(safe.label).not.toContain("topsecret");
    expect(safe.label).not.toContain("abc123");
    expect(risky.highRisk).toBe(true);
    expect(risky.label).toBe("git push");
    expect(ghRisky.highRisk).toBe(true);
    expect(ghRisky.label).toBe("gh pr merge");
    expect(isHighRiskShellCommand("git push origin main")).toBe(true);
    expect(isHighRiskShellCommand("SECRET=topsecret bun /Users/example/build.mjs --token=abc123")).toBe(false);

    // Explicit user stop (session/cancel) clears commands so intentional cancel produces no breadcrumb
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
      expect(JSON.stringify(record)).not.toContain("capture.mjs");
    } finally {
      await rm(paseoHome, { recursive: true, force: true });
    }
  });
});

test("a null load response ends history replay", () => {
  const guard = createGuard();
  guard.incoming(JSON.stringify({ method: "session/load", id: 1, params: { sessionId } }));
  guard.outgoing(JSON.stringify(tool("history")));
  guard.outgoing(JSON.stringify({ id: 1, result: null }));
  guard.outgoing(JSON.stringify(tool("active")));
  expect(guard.getInterruptedSnapshot().map(c => c.toolCallId)).toEqual(["active"]);
});

test("partial updates cannot revive explicit daemons", () => {
  const guard = createGuard();
  guard.outgoing(JSON.stringify(tool("daemon", { rawInput: { IsDaemon: true, CommandLine: "bun run dev" } })));
  guard.outgoing(JSON.stringify(tool("daemon", { sessionUpdate: "tool_call_update", rawInput: undefined })));
  expect(guard.getInterruptedSnapshot()).toEqual([]);
});

test("a parent prompt cannot detach a forwarded child command", () => {
  const guard = createGuard({ shellDetach: true });
  guard.incoming(JSON.stringify(prompt));
  guard.outgoing(JSON.stringify(tool("12345678-1234-1234-1234-123456789abc:child")));
  expect(guard.outgoing(JSON.stringify(end))).toEqual(lines([end]));
});

describe("scoped shell-detach gating and PR #108 tracker", () => {
  test("createGuard defaults fail-closed: emits zero synthetic IsDaemon updates while preserving resume-prompt dedup and interrupted tracking", () => {
    for (const guard of [createGuard(), createGuard({ shellDetach: false })]) {
      const loadReq = {
        jsonrpc: "2.0",
        id: 1,
        method: "session/load",
        params: { sessionId, _meta: { antigravity: { systemPrompt: { append: "dup", keep: 1 } } } },
      };
      expect(JSON.parse(guard.incoming(JSON.stringify(loadReq))).params._meta.antigravity.systemPrompt)
        .toEqual({ keep: 1 });
      guard.outgoing(JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }));

      guard.incoming(JSON.stringify(prompt));
      guard.outgoing(JSON.stringify(tool("subagent-cmd", { rawInput: { CommandLine: "sleep 20", IsDaemon: false } })));
      expect(guard.outgoing(JSON.stringify(end))).toEqual(lines([end]));
      expect(guard.getInterruptedSnapshot().map((c: { toolCallId: string }) => c.toolCallId))
        .toEqual(["subagent-cmd"]);
    }
  });

  test("wrapper process gates PASEO_AGY_GUARD_ACTIVE fail-closed on PASEO_AGY_SHELL_DETACH and strips carrier env", () => {
    const probe = "process.stdout.write(JSON.stringify({active:process.env.PASEO_AGY_GUARD_ACTIVE,detach:process.env.PASEO_AGY_SHELL_DETACH})+'\\n')";
    const script = join(import.meta.dir, "antigravity-session.mjs");
    const runWith = (extra: Record<string, string | undefined>) => {
      const env: Record<string, string> = {};
      for (const [k, v] of Object.entries(process.env)) {
        if (typeof v === "string" && k !== PASEO_AGY_GUARD_ACTIVE_ENV && k !== PASEO_AGY_SHELL_DETACH_ENV) {
          env[k] = v;
        }
      }
      for (const [k, v] of Object.entries(extra)) {
        if (v !== undefined) env[k] = v;
      }
      const res = spawnSync("node", [script, "node", "-e", probe], { encoding: "utf8", env, timeout: 4000 });
      expect(res.status).toBe(0);
      return JSON.parse(res.stdout.trim()) as { active?: string; detach?: string };
    };

    expect(runWith({})).toEqual({ active: "0" });
    expect(runWith({ [PASEO_AGY_GUARD_ACTIVE_ENV]: "1" })).toEqual({ active: "0" });
    expect(runWith({ [PASEO_AGY_SHELL_DETACH_ENV]: "0", [PASEO_AGY_GUARD_ACTIVE_ENV]: "1" })).toEqual({ active: "0" });
    expect(runWith({ [PASEO_AGY_SHELL_DETACH_ENV]: "1", [PASEO_AGY_GUARD_ACTIVE_ENV]: "0" })).toEqual({ active: "1" });
  });

  test("shouldEnableAntigravityShellDetach allows only verified interactive resident bots and fails closed on subagents, schedules, quoted roles, and history", () => {
    // Allowed resident bots
    expect(shouldEnableAntigravityShellDetach({
      purpose: "interactive", labels: {}, metadata: { "personal-assistants.bot-id": "primary" },
    })).toBe(true);
    expect(shouldEnableAntigravityShellDetach({
      purpose: "interactive", labels: {}, metadata: { "personal-assistants.bot-id": "bot-uuid-2" },
    })).toBe(true);
    expect(shouldEnableAntigravityShellDetach({
      purpose: "interactive", labels: { "paseo-bots.bot": "assistant" }, metadata: {},
    })).toBe(true);
    expect(shouldEnableAntigravityShellDetach({
      purpose: "interactive", labels: { "bot-identity.id": "custom:main", "bot-identity.role": "resident" }, metadata: {},
    })).toBe(true);

    // Denied: subagents, task-owners, schedules, delegated, helpers, quoted working roles, history, missing identity
    const deniedCases = [
      { purpose: "history", labels: {}, metadata: { "personal-assistants.bot-id": "primary" } },
      { purpose: "interactive", background: true, labels: {}, metadata: { "personal-assistants.bot-id": "primary" } },
      { purpose: "interactive", labels: {}, metadata: {} },
      { purpose: "interactive", labels: { role: "task-owner" }, metadata: {} },
      { purpose: "interactive", labels: { "paseo.parent-agent-id": "parent-1" }, metadata: { "personal-assistants.bot-id": "primary" } },
      { purpose: "interactive", labels: { '"paseo.parent-agent-id"': '"parent-1"' }, metadata: { "personal-assistants.bot-id": "primary" } },
      { purpose: "interactive", labels: { "paseo.parent-agent-id": "   " }, metadata: { "personal-assistants.bot-id": "primary" } },
      { purpose: "interactive", labels: { "paseo.schedule-id": "s1" }, metadata: { "personal-assistants.bot-id": "primary" } },
      { purpose: "interactive", labels: { '"paseo.schedule-run"': '"r1"' }, metadata: { "personal-assistants.bot-id": "primary" } },
      { purpose: "interactive", labels: {}, metadata: { "personal-assistants.bot-id": "primary", "personal-assistants.schedule-run": "r1" } },
      { purpose: "interactive", labels: {}, metadata: { "personal-assistants.bot-id": "primary", "personal-assistants.delegated-bot-id": "b1" } },
      { purpose: "interactive", labels: {}, metadata: { "personal-assistants.memory-extractor": "primary" } },
      { purpose: "interactive", labels: { "paseo-bots.bot": "assistant", '"paseo-bots.asked-by"': '"parent"' }, metadata: {} },
      { purpose: "interactive", labels: { "bot-identity.id": "mgr", '"bot-identity.role"': "delegated" }, metadata: {} },
      { purpose: "interactive", labels: {}, metadata: { "bot-identity.id": "mgr", '"bot-identity.role"': "delegated" } },
      { purpose: "interactive", labels: { "bot-identity.role": "delegated" }, metadata: { "bot-identity.id": "mgr" } },
      { purpose: "interactive", labels: { "cheapskate.owner": "bot" }, metadata: { "personal-assistants.bot-id": "primary" } },
    ];
    for (const req of deniedCases) {
      expect(shouldEnableAntigravityShellDetach(req)).toBe(false);
    }
  });

  test("agent.open.before scopes shell-detach per session across create/resume/history, composes strictOpen + dispatch env, and neutralizes unwrapped custom AGY guard env", async () => {
    const home = await mkdtemp(join(tmpdir(), "agy-open-scope-"));
    const paseoHome = join(home, ".paseo");
    await mkdir(join(home, ".gemini", "config"), { recursive: true });
    await mkdir(paseoHome, { recursive: true });
    const pluginRoot = join(import.meta.dir, "..");
    await writeFile(join(paseoHome, "config.json"), JSON.stringify({
      agents: {
        providers: {
          antigravity: {
            command: ["agy", "--settings", '{"useG1Credits":false}', "acp", "--disable-telemetry"],
            env: { PASEO_AGY_SESSION_GUARD: "1" },
          },
          "custom-agy-leaky": {
            label: "Custom Leaky",
            extends: "antigravity",
            env: { PASEO_AGY_GUARD_ACTIVE: "1" },
          },
          "custom-agy-clean": {
            label: "Custom Clean",
            extends: "antigravity",
          },
        },
      },
      plugins: { "paseo-smart-router": { path: pluginRoot } },
    }));

    const hooks = new Map<string, Array<(...args: any[]) => unknown>>();
    const mockServer = {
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
        readProviderMeta: async () => [
          {
            id: "antigravity", label: "Antigravity", extendsProvider: null,
            baseFamily: "better-paseo-antigravity", enabled: true, isCustomProfile: false,
            billingMode: "subscription", hasApiKeyEnv: false, baseUrlHost: null,
            isolatedHomePath: null, authStatus: "authenticated", accountLabel: null,
          },
          {
            id: "custom-agy-leaky", label: "Custom Leaky", extendsProvider: "better-paseo-antigravity",
            baseFamily: "better-paseo-antigravity", enabled: true, isCustomProfile: true,
            billingMode: "subscription", hasApiKeyEnv: false, baseUrlHost: null,
            isolatedHomePath: null, authStatus: "authenticated", accountLabel: null,
          },
          {
            id: "custom-agy-clean", label: "Custom Clean", extendsProvider: "better-paseo-antigravity",
            baseFamily: "better-paseo-antigravity", enabled: true, isCustomProfile: true,
            billingMode: "subscription", hasApiKeyEnv: false, baseUrlHost: null,
            isolatedHomePath: null, authStatus: "authenticated", accountLabel: null,
          },
        ],
        probeUsage: async () => [{
          sourceId: "antigravity", status: "available", planLabel: null, balances: [],
          observedAt: new Date().toISOString(),
          windows: [
            { id: "gemini-weekly", label: "Gemini weekly", usedPct: 20, remainingPct: 80, resetsAt: null },
            { id: "gemini-5h", label: "Gemini 5h", usedPct: 10, remainingPct: 90, resetsAt: null },
          ],
        }],
      },
    });

    const mockPaseo = {
      providers: { refresh: async () => {}, snapshot: async () => ({ providers: [], entries: [] }), list: async () => [] },
      usage: { list: async () => [] },
      agents: { list: async () => ({ entries: [] }), ref: () => ({ refresh: async () => null }) },
      workspaces: { ref: () => ({ refresh: async () => null }) },
    } as unknown as Paseo;

    try {
      const openBefore = hooks.get("agent.open.before")?.[0]!;
      const baseReq = {
        agentId: "agent-1",
        provider: "antigravity",
        purpose: "interactive" as const,
        reason: "create" as const,
        background: false,
        labels: {} as Record<string, string>,
        metadata: {} as Record<string, unknown>,
        env: {} as Record<string, string>,
        tools: [{ name: "switch_agent_provider" }, { name: "get_cluster_routing_status" }],
        capabilities: { appendSystemPrompt: true },
        appendSystemPrompt: [],
      };

      // Resident bot (create & resume) -> shell-detach ON, pre-wrapper GUARD_ACTIVE forced "0"
      for (const reason of ["create", "resume"] as const) {
        const botOpen = (await openBefore(
          { request: { ...baseReq, reason, metadata: { "personal-assistants.bot-id": "primary" } } },
          { paseo: mockPaseo },
        )) as { wrap?: string[]; env?: Record<string, string> };
        expect(botOpen.wrap?.at(-1)).toBe(join(pluginRoot, "server", "antigravity-session.mjs"));
        expect(botOpen.env?.[PASEO_AGY_SHELL_DETACH_ENV]).toBe("1");
        expect(botOpen.env?.[PASEO_AGY_GUARD_ACTIVE_ENV]).toBe("0");
      }

      // History load even for resident bot -> shell-detach OFF
      const historyOpen = (await openBefore(
        { request: { ...baseReq, purpose: "history", reason: "resume", metadata: { "personal-assistants.bot-id": "primary" }, env: { PASEO_AGY_GUARD_ACTIVE: "1", PASEO_AGY_SHELL_DETACH: "1" } } },
        { paseo: mockPaseo },
      )) as { wrap?: string[]; env?: Record<string, string> };
      expect(historyOpen.wrap?.at(-1)).toBe(join(pluginRoot, "server", "antigravity-session.mjs"));
      expect(historyOpen.env?.[PASEO_AGY_SHELL_DETACH_ENV]).toBe("0");
      expect(historyOpen.env?.[PASEO_AGY_GUARD_ACTIVE_ENV]).toBe("0");

      // Attached subagent (create & resume) + strict no-credits-burn stripping GEMINI_HOME
      for (const reason of ["create", "resume"] as const) {
        const subOpen = (await openBefore(
          {
            request: {
              ...baseReq,
              reason,
              labels: { "paseo.parent-agent-id": "parent-1", "smart-router.no-credits-burn": "true" },
              metadata: { "smart-router.targetModel": { provider: "antigravity", model: "gemini-4-neon" } },
              env: { GEMINI_HOME: "/tmp/alt", KEEP: "ok", PASEO_AGY_GUARD_ACTIVE: "1", PASEO_AGY_SHELL_DETACH: "1" },
            },
          },
          { paseo: mockPaseo },
        )) as { wrap?: string[]; env?: Record<string, string> };
        expect(subOpen.wrap?.at(-1)).toBe(join(pluginRoot, "server", "antigravity-session.mjs"));
        expect(subOpen.env?.KEEP).toBe("ok");
        expect(subOpen.env).not.toHaveProperty("GEMINI_HOME");
        expect(subOpen.env?.[PASEO_AGY_SHELL_DETACH_ENV]).toBe("0");
        expect(subOpen.env?.[PASEO_AGY_GUARD_ACTIVE_ENV]).toBe("0");
      }

      // Scheduled dispatcher preserves SMART_ROUTER_DISPATCH_AGENT alongside detach=0
      const schedOpen = (await openBefore(
        {
          request: {
            ...baseReq,
            agentId: "sched-agent",
            labels: { "paseo.schedule-id": "sch-1", "paseo.schedule-run": "run-1" },
            metadata: { "smart-router.agySubagentWaitGuard": { version: 1, dispatchSchedules: true } },
            env: { PRESERVED: "1" },
          },
        },
        { paseo: mockPaseo },
      )) as { env?: Record<string, string> };
      expect(schedOpen.env).toMatchObject({
        PRESERVED: "1",
        SMART_ROUTER_DISPATCH_AGENT: "sched-agent",
        [PASEO_AGY_SHELL_DETACH_ENV]: "0",
        [PASEO_AGY_GUARD_ACTIVE_ENV]: "0",
      });

      // H2: Unwrapped custom Antigravity profile with inherited PASEO_AGY_GUARD_ACTIVE=1 in config/env gets forced to "0" (interactive & history)
      for (const purpose of ["interactive", "history"] as const) {
        const leaky = (await openBefore(
          { request: { ...baseReq, provider: "custom-agy-leaky", purpose } },
          { paseo: mockPaseo },
        )) as { wrap?: string[]; env?: Record<string, string> } | undefined;
        expect(leaky?.wrap).toBeUndefined();
        expect(leaky?.env?.[PASEO_AGY_GUARD_ACTIVE_ENV]).toBe("0");
      }

      // Clean unwrapped custom Antigravity profile without guard env stays untouched (zero stale reopen),
      // while an inherited process.env PASEO_AGY_GUARD_ACTIVE=1 is neutralized to "0".
      const prevProcActive = process.env[PASEO_AGY_GUARD_ACTIVE_ENV];
      const prevProcDetach = process.env[PASEO_AGY_SHELL_DETACH_ENV];
      try {
        delete process.env[PASEO_AGY_GUARD_ACTIVE_ENV];
        delete process.env[PASEO_AGY_SHELL_DETACH_ENV];
        const clean = await openBefore(
          { request: { ...baseReq, provider: "custom-agy-clean", purpose: "interactive", reason: "resume" } },
          { paseo: mockPaseo },
        );
        expect(clean).toBeUndefined();

        process.env[PASEO_AGY_GUARD_ACTIVE_ENV] = "1";
        const envLeak = (await openBefore(
          { request: { ...baseReq, provider: "custom-agy-clean", purpose: "interactive", reason: "resume" } },
          { paseo: mockPaseo },
        )) as { env?: Record<string, string> } | undefined;
        expect(envLeak?.env?.[PASEO_AGY_GUARD_ACTIVE_ENV]).toBe("0");
      } finally {
        if (prevProcActive === undefined) delete process.env[PASEO_AGY_GUARD_ACTIVE_ENV];
        else process.env[PASEO_AGY_GUARD_ACTIVE_ENV] = prevProcActive;
        if (prevProcDetach === undefined) delete process.env[PASEO_AGY_SHELL_DETACH_ENV];
        else process.env[PASEO_AGY_SHELL_DETACH_ENV] = prevProcDetach;
      }
    } finally {
      cleanup();
      await rm(home, { recursive: true, force: true });
    }
  });

  test("PR #108 regression: agy 1.6.4 post-hook IsDaemon=true update preserves interrupted tracking for explicit false and omitted IsDaemon", async () => {
    for (const initialInput of [
      { CommandLine: "sleep 18", IsDaemon: false },
      { CommandLine: "sleep 18", WaitMsBeforeAsync: 5000 },
    ]) {
      const guard = createGuard({ shellDetach: true });
      guard.incoming(JSON.stringify(prompt));
      guard.outgoing(JSON.stringify(tool("call_agy164", { rawInput: initialInput })));
      // 51-89ms later, agy 1.6.4 emits tool_call_update with hook-overwritten IsDaemon: true
      guard.outgoing(JSON.stringify(tool("call_agy164", {
        sessionUpdate: "tool_call_update",
        name: undefined,
        status: "in_progress",
        rawInput: { CommandLine: "sleep 18", IsDaemon: true, NotificationTimeoutSeconds: 180 },
      })));
      // Because SDK already saw IsDaemon: true on the wire, end_turn skips redundant synthesis
      expect(guard.outgoing(JSON.stringify(end))).toEqual(lines([end]));
      // Snapshot MUST still retain call_agy164 (was dropping 1 -> 0 before fix!)
      expect(guard.getInterruptedSnapshot()).toMatchObject([
        { toolCallId: "call_agy164", label: "sleep", highRisk: false, missingCommand: false },
      ]);

      // Nameless completion frame still removes it cleanly
      guard.outgoing(JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId, update: { sessionUpdate: "tool_call_update", toolCallId: "call_agy164", status: "completed" } },
      }));
      expect(guard.getInterruptedSnapshot()).toEqual([]);
    }

    // With shellDetach OFF, a later IsDaemon: true update cannot be a hook rewrite -> treated as daemon
    const detachedOff = createGuard({ shellDetach: false });
    detachedOff.outgoing(JSON.stringify(tool("call_real_daemon_flip", { rawInput: { CommandLine: "bun dev", IsDaemon: false } })));
    detachedOff.outgoing(JSON.stringify(tool("call_real_daemon_flip", {
      sessionUpdate: "tool_call_update",
      rawInput: { CommandLine: "bun dev", IsDaemon: true },
    })));
    expect(detachedOff.getInterruptedSnapshot()).toEqual([]);
  });

  test("H1: tracks SDK rawInput replacement separately from merged args so losing IsDaemon on later partial update still synthesizes at end_turn", () => {
    const guard = createGuard({ shellDetach: true });
    guard.incoming(JSON.stringify(prompt));
    guard.outgoing(JSON.stringify(tool("c1", { rawInput: { CommandLine: "sleep 30", IsDaemon: false } })));
    guard.outgoing(JSON.stringify(tool("c1", { sessionUpdate: "tool_call_update", rawInput: { IsDaemon: true } })));
    // Later update replaces SDK rawInput with an object omitting IsDaemon (or null / {})
    guard.outgoing(JSON.stringify(tool("c1", { sessionUpdate: "tool_call_update", rawInput: { NotificationTimeoutSeconds: 180 } })));
    const out = guard.outgoing(JSON.stringify(end));
    expect(out.length).toBe(2);
    expect(JSON.parse(out[0]).params.update.rawInput).toEqual({
      CommandLine: "sleep 30",
      NotificationTimeoutSeconds: 180,
      IsDaemon: true,
    });
    expect(out[1]).toBe(JSON.stringify(end));
    // Merged CommandLine survived partial rawInput updates for interrupted snapshot too
    expect(guard.getInterruptedSnapshot()[0]).toMatchObject({ toolCallId: "c1", label: "sleep", missingCommand: false });

    // F6: native daemon whose SDK rawInput loses IsDaemon via partial update restores IsDaemon: true
    // on end_turn while staying excluded from interrupted-tasks snapshot
    const daemonGuard = createGuard({ shellDetach: true });
    daemonGuard.incoming(JSON.stringify(prompt));
    daemonGuard.outgoing(JSON.stringify(tool("d1", { rawInput: { CommandLine: "bun dev", IsDaemon: true } })));
    daemonGuard.outgoing(JSON.stringify(tool("d1", { sessionUpdate: "tool_call_update", rawInput: { NotificationTimeoutSeconds: 180 } })));
    const daemonEnd = daemonGuard.outgoing(JSON.stringify(end));
    expect(daemonEnd.length).toBe(2);
    expect(JSON.parse(daemonEnd[0]).params.update.rawInput).toMatchObject({ CommandLine: "bun dev", IsDaemon: true });
    expect(daemonGuard.getInterruptedSnapshot()).toEqual([]);
  });

  test("M1/F3 & edge states: missing first frame, staged args, empty placeholder rawInput, permission pending transition, and partial updates", () => {
    const guard = createGuard({ shellDetach: true });
    // Empty placeholder rawInput on tool_call -> later IsDaemon: true conservatively classified as daemon
    guard.outgoing(JSON.stringify(tool("streamed_daemon", { rawInput: {} })));
    guard.outgoing(JSON.stringify(tool("streamed_daemon", {
      sessionUpdate: "tool_call_update",
      rawInput: { CommandLine: "bun dev", IsDaemon: true },
    })));
    expect(guard.getInterruptedSnapshot()).toEqual([]);

    // Staged foreground args (tool_call({}) -> update({CommandLine}) -> post-hook update({IsDaemon:true})) stays tracked (F3)
    guard.outgoing(JSON.stringify(tool("staged_fg", { status: "pending", rawInput: {} })));
    guard.outgoing(JSON.stringify(tool("staged_fg", {
      sessionUpdate: "tool_call_update", status: "in_progress", rawInput: { CommandLine: "git push origin main" },
    })));
    guard.outgoing(JSON.stringify(tool("staged_fg", {
      sessionUpdate: "tool_call_update", rawInput: { IsDaemon: true },
    })));
    expect(guard.getInterruptedSnapshot()).toMatchObject([
      { toolCallId: "staged_fg", label: "git push", highRisk: true, missingCommand: false },
    ]);
    guard.outgoing(JSON.stringify({
      jsonrpc: "2.0", method: "session/update",
      params: { sessionId, update: { sessionUpdate: "tool_call_update", toolCallId: "staged_fg", status: "completed" } },
    }));

    // Missing first frame with IsDaemon: true -> ignored as daemon
    guard.outgoing(JSON.stringify(tool("missed_daemon", {
      sessionUpdate: "tool_call_update",
      rawInput: { CommandLine: "bun dev", IsDaemon: true },
    })));
    expect(guard.getInterruptedSnapshot()).toEqual([]);

    // Missing first frame with complete foreground CommandLine (omitting IsDaemon) -> tracked & survives post-hook IsDaemon: true (F3)
    guard.outgoing(JSON.stringify(tool("missed_fg_omitted", {
      sessionUpdate: "tool_call_update",
      rawInput: { CommandLine: "git push origin main" },
    })));
    guard.outgoing(JSON.stringify(tool("missed_fg_omitted", {
      sessionUpdate: "tool_call_update",
      rawInput: { IsDaemon: true },
    })));
    expect(guard.getInterruptedSnapshot()).toMatchObject([
      { toolCallId: "missed_fg_omitted", label: "git push", highRisk: true, missingCommand: false },
    ]);
    guard.outgoing(JSON.stringify({
      jsonrpc: "2.0", method: "session/update",
      params: { sessionId, update: { sessionUpdate: "tool_call_update", toolCallId: "missed_fg_omitted", status: "completed" } },
    }));

    // Missing first frame with explicit IsDaemon: false -> tracked, and survives post-hook IsDaemon: true
    guard.outgoing(JSON.stringify(tool("missed_fg", {
      sessionUpdate: "tool_call_update",
      rawInput: { CommandLine: "git push origin main", IsDaemon: false },
    })));
    guard.outgoing(JSON.stringify(tool("missed_fg", {
      sessionUpdate: "tool_call_update",
      rawInput: { IsDaemon: true },
    })));
    expect(guard.getInterruptedSnapshot()).toMatchObject([
      { toolCallId: "missed_fg", label: "git push", highRisk: true, missingCommand: false },
    ]);

    // in_progress -> pending (permission wait) drops from active snapshot; back to in_progress restores it
    guard.outgoing(JSON.stringify({
      jsonrpc: "2.0", method: "session/update",
      params: { sessionId, update: { sessionUpdate: "tool_call_update", toolCallId: "missed_fg", status: "pending" } },
    }));
    expect(guard.getInterruptedSnapshot()).toEqual([]);
    guard.outgoing(JSON.stringify({
      jsonrpc: "2.0", method: "session/update",
      params: { sessionId, update: { sessionUpdate: "tool_call_update", toolCallId: "missed_fg", status: "in_progress" } },
    }));
    expect(guard.getInterruptedSnapshot().map((c: { toolCallId: string }) => c.toolCallId)).toEqual(["missed_fg"]);
  });

  test("H4/F2: session/cancel blocks late tool_call_update, terminal-then-update revival, and cancel/in-flight tool_call races until the next turn", () => {
    const guard = createGuard({ shellDetach: true });
    guard.incoming(JSON.stringify(prompt));
    guard.outgoing(JSON.stringify(tool("canceled_cmd", { rawInput: { CommandLine: "sleep 30", IsDaemon: false } })));
    guard.incoming(JSON.stringify({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } }));

    // In-flight tool_call arriving during cancel teardown MUST NOT enter active tracking (F2)
    guard.outgoing(JSON.stringify(tool("raced_cmd", { rawInput: { CommandLine: "sleep 30", IsDaemon: false } })));
    // Late terminal update followed by explicit IsDaemon: false MUST NOT revive canceled_cmd (F2)
    guard.outgoing(JSON.stringify({
      jsonrpc: "2.0", method: "session/update",
      params: { sessionId, update: { sessionUpdate: "tool_call_update", toolCallId: "canceled_cmd", status: "failed" } },
    }));
    guard.outgoing(JSON.stringify(tool("canceled_cmd", {
      sessionUpdate: "tool_call_update",
      status: "in_progress",
      rawInput: { CommandLine: "sleep 30", IsDaemon: false },
    })));
    expect(guard.outgoing(JSON.stringify({ jsonrpc: "2.0", id: 0, result: { stopReason: "cancelled" } })))
      .toEqual(lines([{ jsonrpc: "2.0", id: 0, result: { stopReason: "cancelled" } }]));
    expect(guard.getInterruptedSnapshot()).toEqual([]);

    // Next turn fresh tool_call tracks cleanly
    guard.incoming(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "session/prompt", params: { sessionId } }));
    guard.outgoing(JSON.stringify(tool("canceled_cmd", { rawInput: { CommandLine: "echo fresh", IsDaemon: false } })));
    expect(guard.getInterruptedSnapshot()).toMatchObject([{ toolCallId: "canceled_cmd", label: "echo" }]);
  });

  test("M2/F4: MAX_KNOWN_CALLS=256 LRU eviction neither evicts 257 concurrent active commands nor revives evicted native daemons", () => {
    const guard = createGuard({ shellDetach: true });
    guard.outgoing(JSON.stringify(tool("long_fg", { rawInput: { CommandLine: "git push origin main", IsDaemon: false } })));
    guard.outgoing(JSON.stringify(tool("daemon_0", { rawInput: { CommandLine: "bun dev", IsDaemon: true } })));

    // Flood 260 active native daemons + 260 completed native daemons + 260 pending calls + 260 concurrent active commands (F4)
    for (let i = 1; i <= 260; i++) {
      guard.outgoing(JSON.stringify(tool(`daemon_active_${i}`, { rawInput: { CommandLine: "bun dev", IsDaemon: true } })));
      guard.outgoing(JSON.stringify(tool(`daemon_done_${i}`, { rawInput: { CommandLine: "bun dev", IsDaemon: true } })));
      guard.outgoing(JSON.stringify({
        jsonrpc: "2.0", method: "session/update",
        params: { sessionId, update: { sessionUpdate: "tool_call_update", toolCallId: `daemon_done_${i}`, status: "completed" } },
      }));
      guard.outgoing(JSON.stringify(tool(`pending_${i}`, { status: "pending", rawInput: { CommandLine: "echo p", IsDaemon: false } })));
      guard.outgoing(JSON.stringify(tool(`concurrent_fg_${i}`, { rawInput: { CommandLine: "echo c", IsDaemon: false } })));
    }
    for (let i = 1; i <= 260; i++) {
      guard.outgoing(JSON.stringify({
        jsonrpc: "2.0", method: "session/update",
        params: { sessionId, update: { sessionUpdate: "tool_call_update", toolCallId: `concurrent_fg_${i}`, status: "completed" } },
      }));
    }

    // 1. Evicted native daemon receiving a named partial update (no rawInput) MUST NOT revive!
    guard.outgoing(JSON.stringify(tool("daemon_0", { sessionUpdate: "tool_call_update", rawInput: undefined })));
    expect(guard.getInterruptedSnapshot().map((c: { toolCallId: string }) => c.toolCallId)).toEqual(["long_fg"]);

    // 2. Active long_fg surviving 260 concurrent active commands + post-hook IsDaemon: true stays tracked with highRisk!
    guard.outgoing(JSON.stringify(tool("long_fg", {
      sessionUpdate: "tool_call_update",
      name: undefined,
      rawInput: { CommandLine: "git push origin main", IsDaemon: true },
    })));
    expect(guard.getInterruptedSnapshot()).toMatchObject([{ toolCallId: "long_fg", label: "git push", highRisk: true }]);

    // 3. Active long_fg receiving nameless completion MUST be cleaned up (never zombie)!
    guard.outgoing(JSON.stringify({
      jsonrpc: "2.0", method: "session/update",
      params: { sessionId, update: { sessionUpdate: "tool_call_update", toolCallId: "long_fg", status: "completed" } },
    }));
    expect(guard.getInterruptedSnapshot()).toEqual([]);
  });

  test("wrapper process writes interrupted-tasks breadcrumb on session/close under agy 1.6.4 dual-frame + shell-detach ON", async () => {
    const paseoHome = await mkdtemp(join(tmpdir(), "agy-164-breadcrumb-"));
    const pluginDataDir = join(paseoHome, "plugin-data", "paseo-smart-router");
    await mkdir(pluginDataDir, { recursive: true });
    try {
      const childScript = [
        "const rl = require('readline').createInterface({ input: process.stdin });",
        "rl.on('line', (line) => {",
        "  const msg = JSON.parse(line);",
        "  if (msg.method === 'session/prompt') {",
        "    console.log(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'tool_call', status: 'in_progress', name: 'run_command', toolCallId: 'call_164', rawInput: { CommandLine: 'sleep 30', IsDaemon: false } } } }));",
        "    console.log(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'tool_call_update', status: 'in_progress', toolCallId: 'call_164', rawInput: { CommandLine: 'sleep 30', IsDaemon: true, NotificationTimeoutSeconds: 180 } } } }));",
        "    console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } }));",
        "  } else if (msg.method === 'session/close') {",
        "    console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }));",
        "    process.exit(0);",
        "  }",
        "});",
      ].join("\n");

      const proc = spawn("node", [join(import.meta.dir, "antigravity-session.mjs"), "node", "-e", childScript], {
        stdio: ["pipe", "pipe", "pipe"],
        env: { ...process.env, PASEO_HOME: paseoHome, PASEO_AGENT_ID: "bot-agent-164", [PASEO_AGY_SHELL_DETACH_ENV]: "1" },
      });

      const exitCode = await new Promise<number | null>((resolve, reject) => {
        const timer = setTimeout(() => { proc.kill("SIGKILL"); reject(new Error("timeout")); }, 4000);
        const rl = createInterface({ input: proc.stdout });
        let closeSent = false;
        rl.on("line", (line) => {
          const msg = JSON.parse(line) as { id?: number; result?: { stopReason?: string } };
          if (!closeSent && msg.id === 1 && msg.result?.stopReason === "end_turn") {
            closeSent = true;
            proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "session/close", params: { sessionId: "s1" } })}\n`);
          }
        });
        proc.once("close", (code) => { clearTimeout(timer); resolve(code); });
        proc.once("error", (err) => { clearTimeout(timer); reject(err); });
        proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "session/prompt", params: { sessionId: "s1" } })}\n`);
      });
      expect(exitCode).toBe(0);

      const dir = join(pluginDataDir, "interrupted-tasks");
      const files = (await readdir(dir)).filter((f) => f.endsWith(".json"));
      expect(files.length).toBe(1);
      const record = JSON.parse(await readFile(join(dir, files[0]!), "utf8"));
      expect(record.agentId).toBe("bot-agent-164");
      expect(record.commands).toMatchObject([{ toolCallId: "call_164", label: "sleep", highRisk: false }]);
    } finally {
      await rm(paseoHome, { recursive: true, force: true });
    }
  });
});
