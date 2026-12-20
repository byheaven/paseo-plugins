import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGuard } from "./antigravity-session.mjs";
import { antigravitySessionWrap } from "./antigravity-launch";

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

  test("keeps the genuine prompt open until end_turn, leaving permissions, subagents and completed tools alone", () => {
    const guard = createGuard();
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
});
