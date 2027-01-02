import { expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { PromptChecker } from "./prompt-checker";
import { classify, isPromptGuardProbeLabel, planCheck, PromptGuard, turnMessage } from "./prompt-guard";

test("only qualified dispatches get review or exploration warnings", () => {
  const readback = "auth_write_missing_positive_readback", scope = "unlocated_write_scope_lock";
  const quote = "parent_quote_attribution_mismatch", review = "review_envelope_spoiler";
  const design = "open_design_example_contamination", prescription = "dispatcher_over_prescription";
  const legacy = { [readback]: 0.85, [scope]: 0.849, [quote]: 1, [review]: 0.93, [design]: 0.86 };
  const scores = { ...legacy, [prescription]: 0.85 };
  const locked = planCheck("Fix backend", "Goal: locked. Fix login. Review the logs.", true, false);
  expect(classify(locked, scores)?.warnings).toEqual([readback, prescription]);
  expect(classify(locked, legacy)?.warnings).toEqual([readback]);
  expect(classify(locked, { ...scores, [prescription]: 0.849 })?.warnings).toEqual([readback]);
  expect(classify(locked, { ...scores, [prescription]: NaN })).toBeUndefined();
  const overlap = classify(locked, { ...scores, [readback]: 0, [scope]: 0.91 });
  expect(overlap?.warnings).toEqual([scope]);
  expect(overlap?.scores[prescription]).toBe(0.85);
  expect(planCheck(null, "Goal: locked\nImplement export.\nReview this diff after writing.", true, false).predicates)
    .toEqual([readback, scope, prescription]);
  expect(planCheck(null, "Goal: locked\nIndependent verifier. Review this diff.", true, false).kind)
    .toBe("verifier_dispatch");
  expect(classify(locked, { [readback]: 1 })).toBeUndefined();
  expect(classify(locked, { ...scores, [scope]: NaN })).toBeUndefined();
  expect(classify(planCheck(null, "Goal: open (Grill first)", true, true), scores)?.warnings)
    .toEqual([readback, quote, design, prescription]);
  expect(classify(planCheck("Independent verifier", "Review this diff", true, false), scores)?.warnings)
    .toEqual([readback, review, prescription]);
  for (const role of ["[Independent read-only multimodal verifier]", "Goal: locked · Independent visual A/B blind check"]) {
    expect(planCheck(null, role, true, false).kind).toBe("verifier_dispatch");
  }
  const unknown = classify(planCheck(null, "Look into this", true, false), scores);
  expect(unknown?.shadow).toEqual([review, design]);
  expect(unknown?.warnings).toEqual([readback, prescription]);
  expect(planCheck(null, "Look into this", false, false).predicates).not.toContain(prescription);
  const receipt = planCheck("Review", "QA verdict. Guest save returned 401, passed.", false, false);
  expect(receipt.writeReceipt).toBeTrue();
  expect(receipt.predicates).not.toContain(prescription);
  expect(planCheck(null, "Verified literature author.", false, false).writeReceipt).toBeFalse();
  expect(planCheck(null, "Handoff for acceptance.", false, false).shadow).toEqual([review, design]);
  expect(classify(receipt, scores)?.warnings).toEqual([readback]);
  expect(isPromptGuardProbeLabel({ "smart-router.prompt-guard-probe": "true" })).toBe(true);
  expect(isPromptGuardProbeLabel({ '"smart-router.prompt-guard-probe"': '"true"' })).toBe(true);
  expect(isPromptGuardProbeLabel({ '"smart-router.prompt-guard-probe"': '"false"' })).toBe(false);
});

test("same-host envelopes and remote first rows are distinct from user messages", async () => {
  const message = { event: "message", sender: { id: "sender" }, text: "Review" };
  const user = { type: "user_message", text: "Review" };
  const entry = { turnId: "turn", seqStart: 1, item: user };
  const handle = {
    timeline: { refetch: async () => ({ entries: [entry] }) },
    refresh: async () => ({ agent: { labels: { "paseo.parent-agent-id": "sender", "paseo.parent-server-id": "peer" } } }),
  } as never;
  expect(await turnMessage(handle, "turn")).toBeUndefined();
  expect(await turnMessage(handle, "turn", "other")).toBeUndefined();
  expect(await turnMessage(handle, "turn", "sender", "peer")).toBeUndefined();
  expect((await turnMessage(handle, "turn", "sender"))?.sender.serverId).toBe("peer");
  entry.seqStart = 9;
  expect(await turnMessage(handle, "turn", "sender")).toBeUndefined();
  Object.assign(entry, { item: { type: "tool_call", agentMessage: message } });
  expect(await turnMessage(handle, "other")).toBeUndefined();
  expect(await turnMessage(handle, "turn")).toEqual(message);
  entry.seqStart = 1;
  expect(await turnMessage(handle, "turn")).toEqual({ ...message, firstMessage: true });
});

test("private checker survives a late reply, expires and never launches from portable settings", async () => {
  const home = await mkdtemp(join(tmpdir(), "prompt-check-"));
  const dir = join(home, "plugin-settings", "paseo-smart-router");
  const path = join(dir, "prompt-guard.json");
  const checker = new PromptChecker(home);
  const policy = { enabled: true, expiresAt: new Date(Date.now() + 60_000).toISOString() };
  try {
    await mkdir(dir, { recursive: true });
    const alias = join(home, "link");
    await mkdir(join(home, "work"));
    await symlink(join(home, "work"), alias);
    const worker = [
      'console.log(JSON.stringify({status:"ready"}));',
      'for await (const line of console) {',
      'const {id}=JSON.parse(line); if (id==="late") await Bun.sleep(70);',
      'console.log(JSON.stringify({id,status:"ok",probs:{score:1}})); }',
    ].join("\n");
    await writeFile(path, JSON.stringify({
      command: [process.execPath, "--no-env-file", "-e", worker],
      allowedRoots: [alias], skipPaths: [join(alias, "private")], expiresAt: policy.expiresAt,
    }));
    await chmod(path, 0o644);
    await checker.sync(policy);
    expect(checker.active).toBeFalse();
    await chmod(path, 0o600);
    await checker.sync(policy);
    const start = Date.now();
    while (!checker.local && Date.now() < start + 2000) await delay(10);
    const real = await realpath(join(home, "work"));
    expect(checker.local?.allowedRoots).toEqual([real]);
    expect(checker.local?.skipPaths).toContain(join(real, "private"));
    expect(checker.local?.skipPaths).toContain(join(alias, "private"));
    const check = (id: string, ms: number) => checker.check({ id, deadline: (Date.now() + ms) / 1000, predicates: ["score"] });
    expect((await check("late", 15)).status).toBe("timeout");
    expect((await check("fresh", 1000)).probs).toEqual({ score: 1 });
    await checker.sync({ ...policy, expiresAt: new Date(0).toISOString() });
    expect((await check("after", 100)).status).toBe("skipped");
  } finally {
    checker.stop();
    await rm(home, { recursive: true, force: true });
  }
});

test("verified remote creation gets one separate hint. Direct text, excluded roots and ambiguous senders stay local", async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), "guard-"));
  try {
    const child = { id: "child", workspaceId: "target", title: "Verify", cwd: home, parentAgentId: "parent" };
    const sender = { id: "parent", workspaceId: "source", title: "Author", cwd: home };
    const message = { sender: { id: "parent", serverId: "remote" }, remoteInitial: true,
      event: "message" as const, text: "Goal: locked. Synthetic verification" };
    const before = JSON.stringify({ message, child });
    const input = { initialPrompt: "other task", serverId: "local" };
    const entries = [
      { turnId: "prior", seqEnd: 1, item: { type: "user_message", text: "other user turn" } },
      { turnId: "current", seqEnd: 2, item: { type: "user_message", text: "original request" } },
      { turnId: "current", seqStart: 3, item: { type: "tool_call", detail: { type: "unknown", input },
        mcp: { server: "paseo", tool: "create_agent" } } },
    ];
    const hints: unknown[] = [];
    const target = { refresh: async () => ({ agent: child }), timeline: {
      append: (row: unknown) => { hints.push(row); },
    } };
    const source = { refresh: async () => ({ agent: sender }), timeline: { refetch: async () => ({ entries }) } };
    const workspaces = { ref: () => ({ refresh: async () => ({ workspaceDirectory: home }) }) };
    const peer = { agents: { ref: () => source }, workspaces, dispose: async () => {} };
    const api = { agents: { ref: (id: string) => { expect(id).toBe(child.id); return target; } }, workspaces, hosts: { client: async () => peer } };
    const privatePath = join(home, "excluded");
    await mkdir(privatePath);
    await symlink(privatePath, join(home, "alias"));
    const checks: unknown[] = [];
    const checker = {
      local: { allowedRoots: [home], skipPaths: [privatePath] },
      check: async (req: { predicates: string[] }) => {
        checks.push(req);
        return { status: "ok", probs: Object.fromEntries(req.predicates.map(p => [p, 0.9])) };
      },
    };
    const guard = new PromptGuard(checker as never, home);
    const run = () => guard.observe(api as never, "local", child as never, "turn", message);
    await run();
    input.initialPrompt = message.text + "\n";
    sender.cwd = privatePath;
    await run();
    sender.cwd = home;
    child.cwd = join(home, "alias");
    await run();
    child.cwd = home;
    expect(checks).toHaveLength(0);
    await run();
    expect(checks).toHaveLength(1);
    expect(checks[0]).toMatchObject({ target_text: message.text, parent_text: "original request" });
    expect(hints).toHaveLength(1);
    expect(hints[0]).toMatchObject({ type: "plugin", kind: "prompt-guard", data: { hint: expect.any(String) } });
    expect(JSON.stringify({ message, child })).toBe(before);
    let log = "";
    for (let n = 0; !log && n < 60; n++) {
      await delay(5);
      log = await readFile(join(home, "prompt-guard.jsonl"), "utf8").catch(() => "");
    }
    expect(JSON.parse(log)).toMatchObject({ status: "ok", kind: "dispatch", notice: "appended" });
    expect(log).not.toMatch(/original request|Synthetic|other user turn|remote|parent"|child"/);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
