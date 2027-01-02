import { afterEach, beforeEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgyScheduleHookManager } from "./agy-schedule-hook";

const now = Date.parse("2027-01-01T12:00:00Z");
const user = { type: "USER_INPUT" };
const invoke = { name: "invoke_subagent" };
const manage = (Action = "list") => ({ name: "manage_subagents", args: { Action } });
const wave = (...tool_calls: object[]) => ({ type: "PLANNER_RESPONSE", tool_calls });
const done = { type: "GENERIC", status: "DONE" };
const completed = (ageMs: number) => ({ ...done, created_at: new Date(now - ageMs).toISOString() });
const denied = { type: "GENERIC", status: "ERROR", error: "tool call denied by pre-tool hook: blocked" };
const single = [wave({ name: "run_command" }), done];
const streak = [...single, ...single, ...single];

let home: string;
let paseoHome: string;
let hooksPath: string;
let transcriptPath: string;
let clock: string;
let poll: string;
let advisory: string;
let manager: AgyScheduleHookManager;
const managers: AgyScheduleHookManager[] = [];

function instance(root = paseoHome) {
  const hooks = new AgyScheduleHookManager({ homeOverride: home, paseoHome: root, platform: "linux" });
  managers.push(hooks);
  return hooks;
}

function transcript(...steps: unknown[]) {
  writeFileSync(transcriptPath, steps.map(step => typeof step === "string" ? step : JSON.stringify(step)).join("\n") + "\n");
}

function run(command: string, input: unknown, env: Record<string, string> = {}) {
  const result = spawnSync("/bin/sh", ["-c", command], {
    env: {
      PATH: process.env.PATH, HOME: home, PASEO_HOME: paseoHome, PASEO_AGENT_ID: "agent",
      NODE_OPTIONS: `--require="${clock}"`, ...env,
    },
    input: typeof input === "string" ? input : JSON.stringify(input),
    encoding: "utf8",
    timeout: 5000,
  });
  expect(result.stderr).toBe("");
  expect(result.status).toBe(0);
  return result.stdout;
}

const listInput = () => ({ toolCall: manage(), transcriptPath });
const batchInput = () => ({ invocationNum: 3, transcriptPath });
const list = () => run(poll, listInput());
const batch = () => run(advisory, batchInput());
const config = () => JSON.parse(readFileSync(hooksPath, "utf8"));
const key = "paseo-smart-router-efficiency";

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), "agy-efficiency-"));
  paseoHome = join(home, ".paseo");
  hooksPath = join(home, ".gemini", "config", "hooks.json");
  transcriptPath = join(home, "transcript_full.jsonl");
  // Freeze the clock in the actual child Node process, including the exact expiry millisecond.
  clock = join(home, "clock.cjs");
  writeFileSync(clock, `Date.now = () => ${now};`);
  manager = instance();
  expect((await manager.sync({ enabled: false, forceIncludeDefault: true })).errors).toEqual([]);
  const entry = config()[key];
  expect(entry).toBeDefined();
  poll = entry.PreToolUse[0].hooks[0].command;
  advisory = entry.PreInvocation[0].command;
});

afterEach(() => {
  for (const hooks of managers.splice(0)) hooks.dispose();
  rmSync(home, { recursive: true, force: true });
});

test("only list is debounced, from completion until exactly 120 seconds or a new turn", () => {
  const inFlight = wave(manage());
  transcript(user, inFlight);
  expect(list()).toBe("");
  transcript(user, wave(invoke), completed(0), inFlight);
  expect(JSON.parse(list())).toEqual({
    decision: "deny",
    reason: expect.stringMatching(/^\[SR:SUBAGENT_POLL_DEBOUNCE\].*120 seconds.*end.*turn.*callback/i),
  });
  for (const action of ["kill", "kill_all", "other"]) {
    expect(run(poll, { transcriptPath, toolCall: manage(action) })).toBe("");
  }
  expect(run(poll, { transcriptPath, toolCall: { name: "manage_subagents" } })).toBe("");
  for (const age of [120_000, 120_001, -1]) {
    transcript(user, wave(invoke), completed(age), inFlight);
    expect(list()).toBe("");
  }
  transcript(user, wave(manage()), completed(119_999), inFlight);
  expect(JSON.parse(list()).reason).toContain("1 second");
  transcript(user, wave(manage()), completed(10), user, inFlight);
  expect(list()).toBe("");
});

test("positional results isolate denied, unrelated and unfinished calls from the last real anchor", () => {
  const refused = { ...denied, created_at: new Date(now).toISOString() };
  const mixed = [wave(manage(), { name: "read_file" }), refused, completed(0)];
  const current = { ...wave(manage()), created_at: new Date(now).toISOString(), status: "DONE" };
  transcript(user, current);
  expect(list()).toBe("");
  transcript(user, wave({ name: "read_file" }, manage()), completed(0));
  expect(list()).toBe("");
  transcript(user, wave(invoke), completed(120_000), ...mixed, current);
  expect(list()).toBe("");
  transcript(user, wave(invoke), completed(90_000), ...mixed, current);
  expect(JSON.parse(list()).reason).toContain("30 seconds");
  transcript(user, wave(invoke), completed(120_000), wave({ name: "read_file" }, manage()), refused, completed(1_100));
  expect(JSON.parse(list()).reason).toContain("119 seconds");
  transcript(user, wave(manage("kill_all")), completed(0), wave(invoke), { ...completed(0), status: "RUNNING" }, current);
  expect(list()).toBe("");
  transcript(user, wave(manage()), { ...refused, error: "subagent result unavailable" });
  expect(JSON.parse(list()).decision).toBe("deny");
  transcript(user, { ...wave(manage()), created_at: new Date(now).toISOString() }, done);
  expect(JSON.parse(list()).decision).toBe("deny");
});

test("the flat PreInvocation handler injects one non-blocking step per streak of three single commands", () => {
  const entry = config()[key];
  expect(entry.PreToolUse.map((group: { matcher: string }) => group.matcher)).toEqual(["^manage_subagents$"]);
  expect(entry.PreInvocation).toEqual([{ type: "command", command: expect.any(String), timeout: expect.any(Number) }]);
  expect(entry.PostToolUse).toBeUndefined();
  transcript(user, ...single, ...single);
  expect(batch()).toBe("");
  transcript(user, ...streak);
  expect(run(advisory, { transcriptPath, invocationNum: 2 })).toBe("");
  const output = JSON.parse(batch());
  expect(output).toEqual({
    injectSteps: [{ systemMessage: {
      systemMessage: expect.stringMatching(/^\[SR:BATCH_ADVISORY\].*&&.*;.*parallel/),
    } }],
  });
  const reminder = { type: "SYSTEM_MESSAGE", content: output.injectSteps[0].systemMessage.systemMessage };
  for (const reset of [
    user, { type: "CHECKPOINT" }, reminder, wave(), wave({ name: "read_file" }),
    wave({ name: "run_command" }, { name: "run_command" }),
  ]) {
    transcript(user, ...streak, reset, ...single, ...single);
    expect(batch()).toBe("");
  }
  transcript(user, ...streak, reminder, ...single, { type: "SYSTEM_MESSAGE", content: "notice" }, ...single, ...single);
  expect(JSON.parse(batch())).toEqual(output);
  transcript(user, ...single, ...streak);
  expect(JSON.parse(batch())).toEqual(output);
});

test("both commands fail open on broken inputs and recover using only the current transcript tail", () => {
  for (const [command, input] of [[poll, listInput()], [advisory, batchInput()]] as const) {
    expect(run(command, input)).toBe("");
    expect(run(command, { ...input, transcriptPath: home })).toBe("");
    expect(run(command, { ...input, transcriptPath: undefined })).toBe("");
    expect(run(command, "{")).toBe("");
  }
  transcript(user, wave(invoke), completed(1), ...streak, '{"type":');
  expect(list()).toBe("");
  expect(batch()).toBe("");
  transcript(user, wave(invoke), { ...done, created_at: "invalid" });
  expect(list()).toBe("");
  transcript("x".repeat(2 ** 20), user, wave(invoke), completed(1), ...streak,
    { type: "SYSTEM_MESSAGE", content: "📄".repeat(40_000) });
  expect(JSON.parse(list()).decision).toBe("deny");
  expect(JSON.parse(batch()).injectSteps).toHaveLength(1);
});

test("an unavailable efficiency directory never blocks opening and recovers on the next sync", async () => {
  transcript(user, wave(invoke), completed(1), ...streak);
  const dir = manager.getEfficiencySentinelDir();
  rmSync(dir, { recursive: true });
  writeFileSync(dir, "");
  await manager.ensureSessionGuard();
  expect((await manager.ensureSynced()).errors).toEqual([]);
  expect(list()).toBe("");
  expect(batch()).toBe("");
  rmSync(dir);
  expect((await manager.ensureSynced()).errors).toEqual([]);
  expect(JSON.parse(list()).decision).toBe("deny");
  expect(JSON.parse(batch()).injectSteps).toHaveLength(1);
});

test("a shared file activates only for Paseo with a live marker in its own home", async () => {
  const other = join(home, "second");
  const sibling = instance(other);
  transcript(user, wave(invoke), completed(1), ...streak);
  for (const [command, input] of [[poll, listInput()], [advisory, batchInput()]] as const) {
    expect(run(command, input, { PASEO_AGENT_ID: "" })).toBe("");
    expect(run(command, input, { PASEO_HOME: other })).toBe("");
    expect(run(command, input, { PASEO_HOME: "" })).not.toBe("");
  }
  await sibling.ensureSessionGuard();
  manager.dispose();
  const dir = manager.getEfficiencySentinelDir();
  const stale = join(dir, "pid-2147483647-dead.enabled");
  writeFileSync(stale, "");
  for (const [command, input] of [[poll, listInput()], [advisory, batchInput()]] as const) {
    expect(run(command, input)).toBe("");
    expect(run(command, input, { PASEO_HOME: other })).not.toBe("");
  }
  const reload = instance();
  await reload.sync({ enabled: true });
  expect(existsSync(stale)).toBe(false);
  expect(JSON.parse(list()).decision).toBe("deny");
  sibling.dispose();
  expect(run(poll, listInput(), { PASEO_HOME: other })).toBe("");
  expect(JSON.parse(batch()).injectSteps).toHaveLength(1);
});

test("repair and overlapping reloads keep independent markers and never remove shared hooks", async () => {
  const original = config();
  delete original[key];
  const legacy = { ...original, unrelated: { Stop: [] } };
  writeFileSync(hooksPath, JSON.stringify(legacy));
  await manager.ensureSynced();
  expect(config()).toMatchObject(legacy);
  expect(config()[key]).toBeDefined();
  const marker = manager.getEfficiencyMarkerPath();
  rmSync(marker);
  await manager.ensureSynced();
  expect(existsSync(marker)).toBe(true);
  const reload = instance();
  await Promise.all([manager.sync({ enabled: true }), reload.ensureSessionGuard()]);
  const dir = manager.getEfficiencySentinelDir();
  expect(readdirSync(dir)).toHaveLength(2);
  const raw = readFileSync(hooksPath, "utf8");
  const pending = manager.ensureSessionGuard();
  await Promise.resolve();
  manager.dispose();
  expect(existsSync(marker)).toBe(false);
  await pending;
  expect(readdirSync(dir)).toHaveLength(1);
  expect(existsSync(reload.getEfficiencyMarkerPath())).toBe(true);
  reload.dispose();
  expect(readdirSync(dir)).toEqual([]);
  expect(readFileSync(hooksPath, "utf8")).toBe(raw);
});
