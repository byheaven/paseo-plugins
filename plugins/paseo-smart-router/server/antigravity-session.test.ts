import { describe, expect, test } from "bun:test";
import { runAcpProvider } from "@getpaseo/plugin/server/acp";
import type { ProviderEvent } from "@getpaseo/plugin/server/provider";
import { EventEmitter, once } from "node:events";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { omitRepeatedPrompt } from "./antigravity-session.mjs";
import { antigravitySessionWrap } from "./antigravity-launch";

const wrapper = join(import.meta.dir, "antigravity-session.mjs");

// A wire reply can end while its shell command is still live. Only a peer steer releases this fixture.
const shellSession = `
  const send = frame => console.log(JSON.stringify({ jsonrpc: "2.0", ...frame }));
  const update = update => send({ method: "session/update", params: { sessionId: "native", update } });
  const shell = { toolCallId: "start", name: "run_command", title: "Command", kind: "execute" };
  require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
    const { id, method, params } = JSON.parse(line);
    if (method === "initialize") return send({ id, result: { protocolVersion: 1, agentCapabilities: {} } });
    if (method === "session/new") return send({ id, result: { sessionId: "native" } });
    if (method !== "session/prompt") return;
    const text = params.prompt[0].text;
    if (text === "start" || text === "daemon") {
      const rawInput = { CommandLine: "example" };
      if (text === "daemon") rawInput.IsDaemon = true;
      update({ ...shell, toolCallId: text, sessionUpdate: "tool_call", status: "in_progress", rawInput });
      send({ id, result: { stopReason: "end_turn", usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } } });
    } else {
      update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "received" } });
      send({ id, result: { stopReason: "end_turn" } });
      update({ ...shell, sessionUpdate: "tool_call_update", status: "completed", rawOutput: { exit_code: 0 } });
      update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "resuming" } });
      update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "finished" } });
      update({ sessionUpdate: "usage_update", used: 5, size: 100 });
    }
  });
`;

describe("official session continuity", () => {
  test("only removes the second append on a native load, preserving every other extension", () => {
    const params = { sessionId: "active", _meta: { other: 9, antigravity: { systemPrompt: { append: "delta", another: 7 }, keep: true } } };
    for (const method of ["session/new", "session/prompt", "other"]) {
      const original = JSON.stringify({ method, params });
      expect(omitRepeatedPrompt(original)).toBe(original);
    }
    const request = { id: 1, method: "session/load", params };
    expect(JSON.parse(omitRepeatedPrompt(JSON.stringify(request)))).toEqual({
      ...request, params: { sessionId: "active", _meta: { other: 9, antigravity: { systemPrompt: { another: 7 }, keep: true } } },
    });
    expect(omitRepeatedPrompt("unrecognized frame")).toBe("unrecognized frame");
  });

  test("Paseo accepts a peer steer during a shell wait and settles once after the resumed reply", async () => {
    const provider = runAcpProvider({
      id: "example", label: "Example", command: ["node", "-e", shellSession],
      acpOptions: {
        deferTurnOnRunningTools: {
          keepsTurnOpen: ({ input }) => !(input && typeof input === "object" && "IsDaemon" in input && input.IsDaemon === true),
        },
      },
    });
    const conn = await provider.connect({
      versions: [1], capabilities: ["prompt.message", "prompt.steer", "session.launch_wrap"],
    });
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
    const wait = (name: string) => once(signals, name, { signal: AbortSignal.timeout(3000) });
    try {
      const ready = wait("session.ready");
      await conn.send({
        type: "session.open", sessionId: "active", requestId: "open", history: "skip",
        config: { cwd: import.meta.dir, env: {}, mcpServers: {}, settings: {}, persist: false, wrap: ["node", wrapper] },
      });
      await ready;
      // The SDK emits response usage only after draining the preceding tool updates.
      const wireReply = wait("session.usage");
      await prompt("start", "auto");
      await wireReply;
      expect(events.filter(e => e.type === "session.turn").map(e => e.state)).toEqual(["started"]);
      const completed = wait("completed");
      await prompt("peer", "steer");
      await completed;
      expect(events.filter(e => e.type === "session.prompt_result").map(e => e.result.type)).toEqual(["turn", "steer"]);
      expect(events.filter(e => e.type === "session.turn").map(e => e.state)).toEqual(["started", "completed"]);
      const items = events.filter(e => e.type === "timeline.item").map(e => e.item);
      expect(items.filter(i => i.type === "assistant_message").map(i => i.text)).toEqual(["received", "finished"]);
      expect(items.filter(i => i.type === "tool_call").map(i => i.status)).toEqual(["running", "completed"]);

      const detached = wait("completed");
      await prompt("daemon", "auto");
      await detached;
      expect(events.filter(e => e.type === "session.turn").slice(-2).map(e => e.state)).toEqual(["started", "completed"]);
    } finally {
      await conn.close();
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
    const exec = spawnSync("node", [wrapper, "node", "-e",
      "process.stdout.write(JSON.stringify(process.argv.slice(1))+'\\n');process.exitCode=19", "a b", "$(echo not-shell)"],
      { input: "private-frame\n", encoding: "utf8", timeout: 4000 });
    expect(exec.status).toBe(19);
    expect(exec.stderr).toBe("");
    expect(JSON.parse(exec.stdout)).toEqual(["a b", "$(echo not-shell)"]);
  });
});
