import { describe, expect, test } from "bun:test";
import { runAcpProvider } from "@getpaseo/plugin/server/acp";
import type { ProviderConnection, ProviderEvent } from "@getpaseo/plugin/server/provider";
import { EventEmitter, once } from "node:events";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { antigravitySessionWrap } from "./antigravity-launch";

const wrapper = join(import.meta.dir, "antigravity-session.mjs");

// The first ACP reply ends while the command is still running.
const shellSession = `
  const send = frame => console.log(JSON.stringify({ jsonrpc: "2.0", ...frame }));
  const update = update => send({ method: "session/update", params: { sessionId: "native", update } });
  const shell = { name: "run_command", title: "Command", kind: "execute" };
  const rawInput = { CommandLine: "printf finished" };
  const message = text => update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
  const finish = (toolCallId, text) => {
    update({ ...shell, toolCallId, sessionUpdate: "tool_call_update", status: "completed", rawOutput: { exit_code: 0 } });
    update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "resuming" } });
    message(text);
    update({ sessionUpdate: "usage_update", used: 5, size: 100 });
  };
  const start = (id, toolCallId) => {
    const input = toolCallId === "daemon" ? { ...rawInput, IsDaemon: true } : rawInput;
    update({ ...shell, toolCallId, sessionUpdate: "tool_call", status: "in_progress", rawInput: input });
    if (toolCallId === "ordinary" || toolCallId === "permission") {
      require("node:child_process").exec(input.CommandLine, (error, output) => {
        if (error) throw error;
        finish(toolCallId, output);
      });
    }
    send({ id, result: { stopReason: "end_turn", usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } } });
  };
  let pending;
  require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
    const { id, method, params, result } = JSON.parse(line);
    if (method === "initialize") return send({ id, result: { protocolVersion: 1, agentCapabilities: {} } });
    if (method === "session/new") return send({ id, result: { sessionId: "native" } });
    if (id === "approval") {
      if (result.outcome.optionId === "run") return start(pending, "permission");
      if (result.outcome.optionId === "skip") message("skipped");
      return send({ id: pending, result: { stopReason: "end_turn" } });
    }
    if (method !== "session/prompt") return;
    const text = params.prompt[0].text;
    if (text === "permission") {
      pending = id;
      return send({ id: "approval", method: "session/request_permission", params: {
        sessionId: "native", toolCall: { ...shell, toolCallId: text, status: "pending", rawInput },
        options: [
          { optionId: "run", kind: "allow_once", name: "Run" },
          { optionId: "skip", kind: "reject_once", name: "Skip" },
        ],
      } });
    }
    if (text === "peer") {
      message("received");
      send({ id, result: { stopReason: "end_turn" } });
      return finish("start", "finished");
    }
    start(id, text);
  });
`;

function observe(conn: ProviderConnection) {
  const signals = new EventEmitter();
  const events: ProviderEvent[] = [];
  conn.onEvent(event => {
    events.push(event);
    if (event.type === "session.turn") signals.emit(event.state);
    signals.emit(event.type);
  });
  const prompt = (text: string, delivery: "auto" | "steer") => conn.send({
    type: "session.prompt", sessionId: "active",
    prompt: { clientMessageId: text, delivery, input: { type: "message", content: [{ type: "text", text }] } },
  });
  const wait = (name: ProviderEvent["type"] | "completed") =>
    once(signals, name, { signal: AbortSignal.timeout(3000) });
  const startShell = async (text: "start" | "ordinary") => {
    // Response usage is emitted only after the SDK drains the preceding tool updates.
    const wireReply = wait("session.usage");
    await prompt(text, "auto");
    await wireReply;
  };
  const turns = () => events.filter(e => e.type === "session.turn").map(e => e.state);
  const items = () => events.filter(e => e.type === "timeline.item").map(e => e.item);
  const tools = () => items().filter(i => i.type === "tool_call").map(i => i.status);
  const replies = () => items().filter(i => i.type === "assistant_message").map(i => i.text);
  return { conn, events, wait, prompt, startShell, turns, tools, replies };
}

function sessionTest(name: string, check: (session: ReturnType<typeof observe>) => Promise<void>) {
  test(name, async () => {
    const provider = runAcpProvider({
      id: "example", label: "Example", command: ["node", "-e", shellSession],
      acpOptions: {
        deferTurnOnRunningTools: {
          keepsTurnOpen: ({ input }) => !(input && typeof input === "object" && "IsDaemon" in input && input.IsDaemon === true),
        },
      },
    });
    const conn = await provider.connect({
      versions: [1], capabilities: ["prompt.message", "prompt.steer", "session.launch_wrap", "permission"],
    });
    const session = observe(conn);
    try {
      const ready = session.wait("session.ready");
      await conn.send({
        type: "session.open", sessionId: "active", requestId: "open", history: "skip",
        config: { cwd: import.meta.dir, env: {}, mcpServers: {}, settings: {}, persist: false, wrap: ["node", wrapper] },
      });
      await ready;
      await check(session);
    } finally {
      await conn.close();
    }
  });
}

describe("official session continuity", () => {
  test("the wrapper enables the hook and strips only the repeated system prompt on native load", () => {
    const params = { sessionId: "active", _meta: { other: 9, antigravity: { systemPrompt: { append: "delta", another: 7 }, keep: true } } };
    const pass = ["session/new", "session/prompt", "other"].map(method => JSON.stringify({ method, params }));
    const request = { id: 1, method: "session/load", params };
    const exec = spawnSync("node", [wrapper, "node", "-e",
      "console.log(process.env.PASEO_AGY_GUARD_ACTIVE); process.stdin.pipe(process.stdout)"], {
      input: [JSON.stringify(request), ...pass, "unrecognized frame", ""].join("\n"),
      env: { ...process.env, PASEO_AGY_GUARD_ACTIVE: "0" }, encoding: "utf8", timeout: 4000,
    });
    expect(exec.status).toBe(0);
    const [active, load, ...frames] = exec.stdout.trimEnd().split("\n");
    expect(active).toBe("1");
    expect(frames).toEqual([...pass, "unrecognized frame"]);
    expect(JSON.parse(load)).toEqual({
      ...request, params: { sessionId: "active", _meta: { other: 9, antigravity: { systemPrompt: { another: 7 }, keep: true } } },
    });
  });

  sessionTest("an ordinary shell settles without a peer steer", async ({ startShell, wait, turns, tools, replies }) => {
    await startShell("ordinary");
    expect(turns()).toEqual(["started"]);
    await wait("completed");
    expect(turns()).toEqual(["started", "completed"]);
    expect(tools()).toEqual(["running", "completed"]);
    expect(replies()).toEqual(["finished"]);
  });

  sessionTest("interrupt cancels the waiting turn and shell tool", async ({ conn, startShell, wait, turns, tools }) => {
    await startShell("start");
    const closed = wait("session.closed");
    await conn.send({ type: "session.interrupt", sessionId: "active", requestId: "stop" });
    await closed;
    expect(turns()).toEqual(["started", "canceled"]);
    expect(tools()).toEqual(["running", "canceled"]);
  });

  for (const behavior of ["deny", "allow"] as const) {
    sessionTest(`Paseo can ${behavior} a shell request through the wrapper`, async ({ conn, events, prompt, wait, replies, tools }) => {
      const permission = wait("session.permission");
      await prompt("permission", "auto");
      await permission;
      const { request } = events.find(e => e.type === "session.permission")!;
      expect(request.input).toEqual({ CommandLine: "printf finished" });
      const completed = wait("completed");
      await conn.send({ type: "session.permission", sessionId: "active", permissionId: request.id, response: { behavior } });
      await completed;
      expect(events.filter(e => e.type === "session.permission_resolved").map(e => e.permissionId)).toEqual([request.id]);
      expect(tools()).toEqual(behavior === "allow" ? ["running", "completed"] : []);
      expect(replies()).toEqual([behavior === "allow" ? "finished" : "skipped"]);
    });
  }

  sessionTest("Paseo accepts a peer steer during a shell wait and settles once after the resumed reply", async ({
    events, prompt, startShell, wait, turns, tools, replies,
  }) => {
    await startShell("start");
    expect(turns()).toEqual(["started"]);
    const completed = wait("completed");
    await prompt("peer", "steer");
    await completed;
    expect(events.filter(e => e.type === "session.prompt_result").map(e => e.result.type)).toEqual(["turn", "steer"]);
    expect(turns()).toEqual(["started", "completed"]);
    expect(replies()).toEqual(["received", "finished"]);
    expect(tools()).toEqual(["running", "completed"]);

    const detached = wait("completed");
    await prompt("daemon", "auto");
    await detached;
    expect(turns().slice(-2)).toEqual(["started", "completed"]);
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
    const exec = spawnSync("node", [wrapper, "node", "-e",
      "process.stdout.write(JSON.stringify(process.argv.slice(1))+'\\n');process.exitCode=19", "a b", "$(echo not-shell)"],
      { input: "private-frame\n", encoding: "utf8", timeout: 4000 });
    expect(exec.status).toBe(19);
    expect(exec.stderr).toBe("");
    expect(JSON.parse(exec.stdout)).toEqual(["a b", "$(echo not-shell)"]);
  });
});
