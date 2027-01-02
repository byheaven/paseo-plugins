import { expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { parseSmartRouterConfig } from "../shared/settings";
import { shouldAutoProtectChildBilling } from "./dispatch-guard";
import { ExitGateBroker } from "./exit-gate-broker";
import { PromptChecker, type PromptCheckRequest } from "./prompt-checker";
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

test("dispatch observation cancels stale message, peer and checker completions with unchanged expiration", async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), "guard-toggle-"));
  try {
    const policy = { enabled: true, expiresAt: new Date(Date.now() + 60_000).toISOString() };
    const agent = { id: "child", workspaceId: "work", cwd: home, parentAgentId: "parent", metadata: {} };
    const message = { event: "message" as const, text: "Goal: locked. Implement", sender: { id: "parent", serverId: "peer" } };
    const submitted = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<void>();
    const connecting = Promise.withResolvers<void>();
    const connected = Promise.withResolvers<void>();
    let checks = 0, reads = 0, closed = 0;
    const hints: unknown[] = [];
    const guard = new PromptGuard({
      local: { allowedRoots: [home], skipPaths: [] },
      active: true,
      sync: async () => {},
      check: async ({ predicates }) => {
        checks++;
        submitted.resolve();
        await answer.promise;
        return { status: "ok", probs: Object.fromEntries(predicates.map(p => [p, 1])) };
      },
    } as never, home);
    const workspaces = { ref: () => ({ refresh: async () => ({ workspaceDirectory: home }) }) };
    const api = {
      workspaces,
      agents: { ref: () => ({
        refresh: async () => { reads++; return { agent }; },
        timeline: { append: async row => { hints.push(row); } },
      }) },
      hosts: { client: async () => {
        connecting.resolve();
        await connected.promise;
        return {
          workspaces, dispose: async () => { closed++; },
          agents: { ref: () => ({
            refresh: async () => { reads++; return { agent: { id: "parent", cwd: home, workspaceId: "source" } }; },
            timeline: { refetch: async () => ({ entries: [] }) },
          }) },
        };
      } },
    };
    const run = (input = Promise.resolve(message)) => guard.observeTurn(api as never, "local", agent as never, "turn", input);
    const toggle = async () => {
      await guard.sync({ ...policy, dispatchObserve: false });
      const before = [reads, checks];
      await run();
      expect([reads, checks]).toEqual(before);
      await guard.sync(policy);
    };
    await guard.sync(policy);
    const waiting = Promise.withResolvers<typeof message>();
    const first = run(waiting.promise);
    await toggle();
    waiting.resolve(message);
    await first;
    expect(reads).toBe(0);
    const second = run();
    await connecting.promise;
    await toggle();
    connected.resolve();
    await second;
    expect([reads, closed, checks]).toEqual([1, 1, 0]);
    const third = run();
    await submitted.promise;
    await toggle();
    answer.resolve();
    await third;
    expect([checks, hints.length]).toEqual([1, 0]);
    await run();
    expect([checks, hints.length]).toEqual([2, 1]);
  } finally { await rm(home, { recursive: true, force: true }); }
});

test("dispatch opt-out and malformed overrides keep the real checker, exit broker and child billing independent", async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), "guard-exit-"));
  const dir = join(home, "plugin-settings", "paseo-smart-router");
  const checking = Promise.withResolvers<void>();
  class LocalChecker extends PromptChecker {
    override check(input: PromptCheckRequest) {
      const result = super.check(input);
      if (input.kind === "dispatch") checking.resolve();
      return result;
    }
  }
  const guard = new PromptGuard(new LocalChecker(home), home);
  const broker = new ExitGateBroker({ checker: guard.checker, paseoHome: home });
  const expiresAt = new Date(Date.now() + 60_000).toISOString();
  try {
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "prompt-guard.json"), JSON.stringify({
      command: [process.execPath, "--no-env-file", "-e", [
        'console.log(JSON.stringify({status:"ready"}));',
        'for await (const line of console) { const {id,predicates,kind,signal}=JSON.parse(line);',
        'if (signal!==undefined) throw Error("unexpected adapter input"); if (kind==="dispatch") continue;',
        'console.log(JSON.stringify({id,status:"ok",probs:Object.fromEntries(predicates.map(k=>[k,1]))})); }',
      ].join("\n")],
      allowedRoots: [home], skipPaths: [join(home, "private")], expiresAt,
    }), { mode: 0o600 });
    const ready = Promise.withResolvers<void>();
    const stop = guard.checker.subscribeStateChange(() => { if (guard.checker.active) ready.resolve(); });
    await guard.sync({ enabled: true, expiresAt });
    await ready.promise;
    stop();
    const generation = guard.checker.configGeneration;
    const agent = { id: "worker", provider: "codex", cwd: home, workspaceId: "work", metadata: {} };
    const hints: unknown[] = [];
    const entries = [
      { turnId: "turn", item: { type: "tool_call", name: "Edit", status: "completed",
        detail: { type: "edit", filePath: join(home, "app.ts") } } },
      { turnId: "turn", item: { type: "assistant_message", text: "All tests passed. Ready to ship." } },
    ];
    const api = {
      agents: { ref: () => ({ refresh: async () => ({ agent }), timeline: {
        refetch: async () => ({ entries }), append: async (row: unknown) => { hints.push(row); },
      } }) },
      workspaces: { ref: () => ({ refresh: async () => ({ workspaceDirectory: home }) }) },
    };
    const dispatch = guard.observe(api as never, "local", agent as never, "launch", {
      event: "message", sender: { id: "parent" }, text: "Goal: locked. Implement",
    });
    await checking.promise;
    expect(guard.checker.pendingCount).toBe(1);
    await broker.sync({ turnExitMode: "enforce", askCardMode: "off", ruleReadGuard: false });
    for (const dispatchObserve of [false, "invalid", true]) {
      const { policy } = parseSmartRouterConfig({ policy: {
        promptGuard: { enabled: true, expiresAt, dispatchObserve },
        exitGates: { turnExitMode: "enforce" },
      } });
      const prior = hints.length;
      const exit = broker.observeNonAgyTurnAfter(api as never, agent as never, { kind: "completed" }, "turn");
      await guard.sync(policy.promptGuard);
      expect(guard.checker.pendingCount).toBe(0);
      await dispatch;
      expect(guard.isDispatchObserveActive).toBe(dispatchObserve !== false);
      expect(guard.checker.configGeneration).toBe(generation);
      await broker.sync(policy.exitGates);
      await exit;
      expect(hints).toHaveLength(prior + 1);
      const child = { parentAgentId: "parent" };
      for (const flag of [true, undefined, false]) {
        const billing = parseSmartRouterConfig({ policy: { ...policy, requireChildBillingProtection: flag } }).policy.requireChildBillingProtection;
        expect(shouldAutoProtectChildBilling(child, null, "", billing)).toBe(flag === true);
        expect(shouldAutoProtectChildBilling(child, "Build", "Implement", billing)).toBe(flag !== false);
        expect(shouldAutoProtectChildBilling(child, "Review", "", billing)).toBe(true);
      }
    }
  } finally {
    broker.dispose();
    guard.checker.stop();
    await rm(home, { recursive: true, force: true });
  }
});
