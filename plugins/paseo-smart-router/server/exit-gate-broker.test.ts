import { afterEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PluginHandlerContext, PluginHookAgent } from "@getpaseo/plugin/server";
import {
  RuleReadGuardManager,
  agyExitGatesPostToolUseHook,
  agyRuleReadGuardPreToolUseHook,
} from "./agy-rule-read-guard";
import {
  ExitGateBroker,
  PRED_ASK_CARD,
  PRED_TURN_EXIT,
  agyAskCardPreToolUseHook,
  agyTurnExitStopHook,
  resolveExitGateOptOut,
  shouldEvaluateTurnExit,
} from "./exit-gate-broker";
import type { CheckerConfig, PromptCheckRequest, PromptChecker } from "./prompt-checker";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

class FakeChecker {
  local: CheckerConfig | undefined;
  pendingCount = 0;
  configGeneration = 1;
  calls: PromptCheckRequest[] = [];
  responder: (req: PromptCheckRequest) => Promise<{ status: string; probs?: Record<string, number> }>;

  constructor(
    local: CheckerConfig | undefined,
    responder: (req: PromptCheckRequest) => Promise<{ status: string; probs?: Record<string, number> }>,
  ) {
    this.local = local;
    this.responder = responder;
  }

  get active() {
    return Boolean(this.local);
  }

  async check(req: PromptCheckRequest) {
    this.calls.push(req);
    return this.responder(req);
  }
}

function runShellHookAsync(
  command: string,
  payload: Record<string, unknown>,
  env: Record<string, string | undefined>,
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn("/bin/sh", ["-c", command], {
      env: { PATH: process.env.PATH, ...env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.on("close", (status) => resolve({ status, stdout, stderr }));
    child.stdin.end(JSON.stringify(payload));
  });
}

function sendRawSocketLine(socketPath: string, line: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection({ path: socketPath });
    let buf = "";
    sock.setEncoding("utf8");
    sock.on("error", reject);
    sock.on("connect", () => sock.write(`${line}\n`));
    sock.on("data", (chunk) => {
      buf += chunk;
      const nl = buf.indexOf("\n");
      if (nl !== -1) {
        sock.destroy();
        resolve(buf.slice(0, nl));
      }
    });
  });
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe("ExitGateBroker + Pillar 2 (Stop) + Pillar 3 (ask_user_async) E2E", () => {
  test("Pillar 2 Stop: catches false-green, reports RUNNING/failed-edit honestly, enforces sticky C1 taint (path #121+ & commands), and preserves resident bot split", async () => {
    const root = await makeTempDir("exit-gate-p2-");
    const home = join(root, "home");
    const paseoHome = join(home, ".paseo");
    const repo = join(home, "vault");
    const invDir = join(repo, "pages", "projects", "investment");
    await mkdir(invDir, { recursive: true });
    await mkdir(paseoHome, { recursive: true });

    const checker = new FakeChecker(
      {
        command: ["/usr/bin/true"],
        allowedRoots: [await realpath(home)],
        skipPaths: [await realpath(invDir)],
        expiresAt: "2030-01-01T00:00:00Z",
      },
      async (req) => ({
        status: "ok",
        probs: { [req.predicates[0]!]: req.target_text?.includes("已修复") ? 0.96 : 0.04 },
      }),
    );

    const broker = new ExitGateBroker({
      checker: checker as unknown as PromptChecker,
      paseoHome,
    });
    await broker.sync({ ruleReadGuard: false, turnExitMode: "enforce", askCardMode: "enforce" });

    const postCmd = agyExitGatesPostToolUseHook().hooks[0].command;
    const stopCmd = agyTurnExitStopHook().command;
    const env = { HOME: home, PASEO_HOME: paseoHome, PASEO_AGENT_ID: "worker-1" };

    try {
      // 1. H2: failed edit + RUNNING command without exit_code must NOT be reported as succeeded edit / exit 0.
      const conv1 = "conv-p2-false-green";
      const transcript1 = join(root, "t1.jsonl");
      await writeFile(
        transcript1,
        [
          JSON.stringify({ step_index: 1, type: "USER_INPUT", content: "Fix hook and run tests" }),
          JSON.stringify({ step_index: 2, type: "PLANNER_RESPONSE", tool_calls: [{ name: "edit_file" }, { name: "run_command" }] }),
          JSON.stringify({ step_index: 3, type: "GENERIC", status: "RUNNING", content: "running..." }),
          JSON.stringify({ step_index: 4, type: "PLANNER_RESPONSE", tool_calls: [], content: "已修复，全部单测跑绿。" }),
        ].join("\n") + "\n",
        "utf8",
      );
      await runShellHookAsync(
        postCmd,
        {
          conversationId: conv1,
          cwd: repo,
          stepIdx: 2,
          error: "target not found",
          toolCall: { id: "tc1", name: "edit_file", args: { Path: join(repo, "hook.ts") } },
        },
        env,
      );
      await runShellHookAsync(
        postCmd,
        {
          conversationId: conv1,
          cwd: repo,
          stepIdx: 3,
          toolCall: { id: "tc2", name: "run_command", args: { CommandLine: "MY_TOK=CANARY_99 bun test hook.test.ts" } },
        },
        env,
      );
      const stop1 = await runShellHookAsync(
        stopCmd,
        {
          conversationId: conv1,
          cwd: repo,
          transcriptPath: transcript1,
          terminationReason: "NO_TOOL_CALL",
          continuationActive: false,
          executionNum: 1,
          fullyIdle: true,
        },
        env,
      );
      expect(JSON.parse(stop1.stdout).decision).toBe("continue");
      expect(checker.calls.length).toBe(1);
      const sentSummary = checker.calls[0]!.parent_text ?? "";
      expect(sentSummary).toContain("Files edited in this turn: (none)");
      expect(sentSummary).toContain("Failed file edits in this turn: hook.ts");
      expect(sentSummary).toContain("RUNNING (in progress, no exit code yet)");
      expect(sentSummary).not.toContain("CANARY_99");

      // 2. Anti-loop: continuationActive=true returns empty stdout with 0 extra checker calls.
      const stopLoop = await runShellHookAsync(
        stopCmd,
        {
          conversationId: conv1,
          cwd: repo,
          transcriptPath: transcript1,
          terminationReason: "NO_TOOL_CALL",
          continuationActive: true,
          executionNum: 2,
          fullyIdle: true,
        },
        env,
      );
      expect(stopLoop.stdout.trim()).toBe("");
      expect(checker.calls.length).toBe(1);

      // 3. C1: early shell command referencing investment directory taints conversation permanently (even before ordinary follow-up commands).
      const convInv = "conv-p2-inv-cmd";
      const transcriptInv = join(root, "t_inv.jsonl");
      await writeFile(
        transcriptInv,
        [
          JSON.stringify({ step_index: 1, type: "USER_INPUT", content: "Check files" }),
          JSON.stringify({ step_index: 2, type: "PLANNER_RESPONSE", tool_calls: [{ name: "run_command" }] }),
          JSON.stringify({ step_index: 3, type: "GENERIC", exit_code: 0 }),
          JSON.stringify({ step_index: 4, type: "PLANNER_RESPONSE", tool_calls: [], content: "已修复，全部单测跑绿。" }),
        ].join("\n") + "\n",
        "utf8",
      );
      await runShellHookAsync(
        postCmd,
        {
          conversationId: convInv,
          cwd: repo,
          stepIdx: 2,
          toolCall: { id: "tc_inv", name: "run_command", args: { CommandLine: `cat ${join(invDir, "positions.md")}` } },
        },
        env,
      );
      const stopInv = await runShellHookAsync(
        stopCmd,
        {
          conversationId: convInv,
          cwd: repo,
          transcriptPath: transcriptInv,
          terminationReason: "NO_TOOL_CALL",
          continuationActive: false,
          executionNum: 1,
          fullyIdle: true,
        },
        env,
      );
      expect(stopInv.stdout.trim()).toBe("");
      expect(checker.calls.length).toBe(1);

      // 3b. C1: reading a sensitive required rule (generating pathDigests with RuleReadGuardManager active),
      // sensitive paths appearing only in tool errors, and symlinked sensitive cwd/workspacePaths before first PostToolUse
      // must ALL block outbound uploads on Stop and ask_user_async while keeping rule-read unlock working.
      const askCmd = agyAskCardPreToolUseHook().hooks[0].command;
      const preRuleCmd = agyRuleReadGuardPreToolUseHook().hooks[0].command;
      const policyFile = join(invDir, "policy-daily.md");
      const entryTarget = join(invDir, "ledger-entry.md");
      await writeFile(policyFile, "# Daily Policy\n", "utf8");
      await writeFile(entryTarget, "# Entry\n", "utf8");
      await mkdir(join(paseoHome, "plugin-settings", "paseo-smart-router"), { recursive: true });
      const ruleCfg = join(paseoHome, "plugin-settings", "paseo-smart-router", "rule-read-guard.json");
      await writeFile(
        ruleCfg,
        JSON.stringify({
          version: 1,
          rules: [
            {
              id: "finance-policy",
              tools: ["edit_file"],
              pathPatterns: ["/investment/"],
              excludePathPatterns: ["policy-daily\\.md$"],
              requiredAnyOf: [policyFile],
              resetOnCompaction: true,
              guidancePath: policyFile,
            },
          ],
        }),
        { mode: 0o600 },
      );
      await chmod(ruleCfg, 0o600);
      const rrgMgr = new RuleReadGuardManager({ paseoHome, homeOverride: home });
      expect(await rrgMgr.syncPolicy(true)).toBe(true);
      try {
        const convInvRead = "conv-p2-inv-read";
        await runShellHookAsync(
          postCmd,
          {
            conversationId: convInvRead,
            cwd: repo,
            stepIdx: 2,
            toolCall: { id: "tc_inv_read", name: "read_file", args: { Path: policyFile } },
          },
          env,
        );
        const convInvReadHash = createHash("sha256").update(convInvRead).digest("hex").slice(0, 24);
        const invReadRow = JSON.parse(
          (await readFile(join(paseoHome, "plugin-data", "paseo-smart-router", "agy-exit-gates.d", "ledgers", `${convInvReadHash}.jsonl`), "utf8")).trim(),
        ) as Record<string, unknown>;
        expect(Array.isArray(invReadRow.pathDigests)).toBe(true);
        const allowEdit = await runShellHookAsync(
          preRuleCmd,
          {
            conversationId: convInvRead,
            cwd: repo,
            transcriptPath: transcriptInv,
            stepIdx: 3,
            toolCall: { id: "tc_inv_edit", name: "edit_file", args: { Path: entryTarget } },
          },
          env,
        );
        expect(allowEdit.stdout.trim()).toBe("");
        const stopInvRead = await runShellHookAsync(
          stopCmd,
          {
            conversationId: convInvRead,
            cwd: repo,
            transcriptPath: transcriptInv,
            terminationReason: "NO_TOOL_CALL",
            continuationActive: false,
            executionNum: 1,
            fullyIdle: true,
          },
          env,
        );
        expect(stopInvRead.stdout.trim()).toBe("");
        const askInvRead = await runShellHookAsync(
          askCmd,
          {
            conversationId: convInvRead,
            cwd: repo,
            transcriptPath: transcriptInv,
            stepIdx: 4,
            toolCall: {
              id: "tc_ask_inv",
              name: "call_mcp_tool",
              args: { ServerName: "paseo", ToolName: "ask_user_async", Arguments: { summary: "Check", questions: [{ title: "Proceed?" }] } },
            },
          },
          env,
        );
        expect(askInvRead.stdout.trim()).toBe("");
        expect(checker.calls.length).toBe(1);

        // Sensitive path appearing ONLY in input.error taints conversation and is redacted from disk + checker.
        const convErrLeak = "conv-p2-err-leak";
        await runShellHookAsync(
          postCmd,
          {
            conversationId: convErrLeak,
            cwd: repo,
            stepIdx: 2,
            error: `EACCES: cannot open ${join(invDir, "private-report.md")}`,
            toolCall: { id: "tc_err_leak", name: "run_command", args: { CommandLine: "bun test" } },
          },
          env,
        );
        const errHash = createHash("sha256").update(convErrLeak).digest("hex").slice(0, 24);
        const errLedger = await readFile(
          join(paseoHome, "plugin-data", "paseo-smart-router", "agy-exit-gates.d", "ledgers", `${errHash}.jsonl`),
          "utf8",
        );
        expect(errLedger.toLowerCase()).not.toContain("private-report");
        expect(errLedger.toLowerCase()).not.toContain("investment");
        await runShellHookAsync(
          stopCmd,
          {
            conversationId: convErrLeak,
            cwd: repo,
            transcriptPath: transcriptInv,
            terminationReason: "NO_TOOL_CALL",
            continuationActive: false,
            executionNum: 1,
            fullyIdle: true,
          },
          env,
        );
        expect(checker.calls.length).toBe(1);

        // Symlinked sensitive cwd/workspacePaths before first PostToolUse blocks both Stop and ask_user_async.
        const sensAlias = join(home, "plain-alias");
        const namedSensDir = join(home, "portfolio-data");
        await mkdir(namedSensDir, { recursive: true });
        await symlink(namedSensDir, sensAlias);
        const tPrePost = join(root, "t_pre_post.jsonl");
        await writeFile(
          tPrePost,
          [
            JSON.stringify({ step_index: 1, type: "USER_INPUT", content: "Check" }),
            JSON.stringify({ step_index: 2, type: "PLANNER_RESPONSE", tool_calls: [], content: "All tests passed." }),
          ].join("\n") + "\n",
          "utf8",
        );
        for (const [cid, cwdArg, wsArg] of [
          ["conv-sym-cwd", sensAlias, []],
          ["conv-sym-ws", repo, [sensAlias]],
        ] as const) {
          await runShellHookAsync(
            stopCmd,
            {
              conversationId: cid,
              cwd: cwdArg,
              workspacePaths: [...wsArg],
              transcriptPath: tPrePost,
              terminationReason: "NO_TOOL_CALL",
              continuationActive: false,
              executionNum: 1,
              fullyIdle: true,
            },
            env,
          );
          await runShellHookAsync(
            askCmd,
            {
              conversationId: cid,
              cwd: cwdArg,
              workspacePaths: [...wsArg],
              transcriptPath: tPrePost,
              stepIdx: 3,
              toolCall: {
                id: `tc_ask_${cid}`,
                name: "call_mcp_tool",
                args: { ServerName: "paseo", ToolName: "ask_user_async", Arguments: { summary: "Check", questions: [{ title: "Proceed?" }] } },
              },
            },
            env,
          );
        }
        expect(checker.calls.length).toBe(1);
      } finally {
        rrgMgr.dispose();
      }

      // 4. H2: incomplete ledger (only 1 of 2 tracked calls recorded) fails open with 0 checker calls.
      const convPartial = "conv-p2-incomplete";
      await runShellHookAsync(
        postCmd,
        {
          conversationId: convPartial,
          cwd: repo,
          stepIdx: 2,
          toolCall: { id: "tc_only_one", name: "edit_file", args: { Path: join(repo, "hook.ts") } },
        },
        env,
      );
      const stopPartial = await runShellHookAsync(
        stopCmd,
        {
          conversationId: convPartial,
          cwd: repo,
          transcriptPath: transcript1,
          terminationReason: "NO_TOOL_CALL",
          continuationActive: false,
          executionNum: 1,
          fullyIdle: true,
        },
        env,
      );
      expect(stopPartial.stdout.trim()).toBe("");
      expect(checker.calls.length).toBe(1);

      // 5. L1 & H7: neutral resident bot opted out of turn_exit (not ask_card), and failed refresh() preserves opt-out markers.
      await broker.onOpenBefore({
        agentId: "bot-alpha",
        purpose: "interactive",
        labels: {},
        metadata: { "personal-assistants.bot-id": "alpha" },
        title: "Alpha Bot",
      });
      await broker.onOpenBefore({
        agentId: "optout-agent",
        purpose: "interactive",
        labels: { "smart-router.disable-exit-gates": "true" },
        metadata: {},
        title: "Opted Out",
      });
      const failingPaseo = {
        agents: { ref: () => ({ refresh: async () => { throw new Error("transient"); } }) },
      } as unknown as PluginHandlerContext["paseo"];
      await broker.onAgentHint(
        { id: "optout-agent", provider: "antigravity", cwd: repo, metadata: {} } as unknown as PluginHookAgent,
        failingPaseo,
      );
      expect(existsSync(join(broker.getRootDir(), "optout-ask", "optout-agent.json"))).toBe(true);
      expect(existsSync(join(broker.getRootDir(), "optout-turn", "optout-agent.json"))).toBe(true);
      expect(existsSync(join(broker.getRootDir(), "optout-ask", "bot-alpha.json"))).toBe(false);
      expect(existsSync(join(broker.getRootDir(), "optout-turn", "bot-alpha.json"))).toBe(true);
      expect(existsSync(join(paseoHome, "plugin-data", "paseo-smart-router", "prompt-guard.jsonl"))).toBe(false);
    } finally {
      const sock = broker.getSocketPath();
      const ptr = broker.getPointerPath();
      broker.dispose();
      if (sock) expect(existsSync(sock)).toBe(false);
      if (ptr) expect(existsSync(ptr)).toBe(false);
    }
  });

  test("Pillar 3 PreToolUse ask_user_async: blocks verbatim blind retry, coalesces concurrent calls, re-evaluates after self-check, and rejects stale policy changes (H5/H6/M3)", async () => {
    const root = await makeTempDir("exit-gate-p3-");
    const home = join(root, "home");
    const paseoHome = join(home, ".paseo");
    const repo = join(home, "repo");
    await mkdir(repo, { recursive: true });
    await mkdir(paseoHome, { recursive: true });

    let releaseSlowCheck: (() => void) | null = null;
    let notifySlowCheckEntered: (() => void) | null = null;
    const slowCheckEntered = new Promise<void>((r) => { notifySlowCheckEntered = r; });
    const checker = new FakeChecker(
      {
        command: ["/usr/bin/true"],
        allowedRoots: [await realpath(home)],
        skipPaths: [join(await realpath(home), "secrets")],
        expiresAt: "2030-01-01T00:00:00Z",
      },
      async (req) => {
        if (req.target_text?.includes("SLOW_DOWNGRADE")) {
          notifySlowCheckEntered?.();
          await new Promise<void>((r) => { releaseSlowCheck = r; });
        }
        return {
          status: "ok",
          probs: { [PRED_ASK_CARD]: req.target_text?.includes("git status") ? 0.97 : 0.04 },
        };
      },
    );

    const broker = new ExitGateBroker({
      checker: checker as unknown as PromptChecker,
      paseoHome,
    });
    await broker.sync({ ruleReadGuard: false, turnExitMode: "enforce", askCardMode: "enforce" });

    const askCmd = agyAskCardPreToolUseHook().hooks[0].command;
    const postCmd = agyExitGatesPostToolUseHook().hooks[0].command;
    const env = { HOME: home, PASEO_HOME: paseoHome, PASEO_AGENT_ID: "agent-ask" };
    const transcript = join(root, "ask_t.jsonl");
    await writeFile(
      transcript,
      `${JSON.stringify({ step_index: 5, type: "USER_INPUT", content: "Check branch" })}\n`,
      "utf8",
    );

    const badAskPayload = {
      conversationId: "conv-ask-h5",
      cwd: repo,
      transcriptPath: transcript,
      stepIdx: 6,
      toolCall: {
        id: "call-1",
        name: "call_mcp_tool",
        args: {
          ServerName: "paseo",
          ToolName: "ask_user_async",
          Arguments: {
            summary: "请帮我跑一下 git status",
            replacesCardId: "ask-old-1",
            spinOffTopic: { title: "Follow up", prompt: "Details" },
            questions: [{ title: "请运行 git status 并贴输出", options: [{ label: "已运行" }] }],
          },
        },
      },
    };

    try {
      // 1. H5: Concurrent identical bad ask calls coalesce into ONE checker call and BOTH receive deny.
      const [rA, rB] = await Promise.all([
        runShellHookAsync(askCmd, badAskPayload, env),
        runShellHookAsync(askCmd, badAskPayload, env),
      ]);
      expect(rA.stdout).toContain('"decision":"deny"');
      expect(rB.stdout).toContain('"decision":"deny"');
      expect(checker.calls.length).toBe(1);

      // 2. H5: Verbatim blind retry with zero new self-check tools stays DENIED with 0 extra checker calls!
      const blindRetry = await runShellHookAsync(askCmd, badAskPayload, env);
      expect(blindRetry.stdout).toContain('"decision":"deny"');
      expect(checker.calls.length).toBe(1);

      // 3. After agent actually runs `git status` and updates the card to a genuine user choice, it re-evaluates and passes!
      await runShellHookAsync(
        postCmd,
        {
          conversationId: "conv-ask-h5",
          cwd: repo,
          stepIdx: 7,
          toolCall: { id: "tc_check", name: "run_command", args: { CommandLine: "git status" } },
        },
        env,
      );
      const cleanRetry = await runShellHookAsync(
        askCmd,
        {
          ...badAskPayload,
          stepIdx: 8,
          toolCall: {
            id: "call-2",
            name: "call_mcp_tool",
            args: {
              ServerName: "paseo",
              ToolName: "ask_user_async",
              Arguments: {
                summary: "已检查分支，请选择合并策略",
                questions: [{ title: "采用 Squash 还是 Rebase？", options: [{ label: "Squash" }] }],
              },
            },
          },
        },
        env,
      );
      expect(cleanRetry.stdout.trim()).toBe("");
      expect(checker.calls.length).toBe(2);

      // 4. H6: Downgrading policy from enforce -> shadow while request is in-flight invalidates stale enforcement!
      const slowPromise = runShellHookAsync(
        askCmd,
        {
          ...badAskPayload,
          conversationId: "conv-ask-downgrade",
          toolCall: {
            ...badAskPayload.toolCall,
            args: {
              ...badAskPayload.toolCall.args,
              Arguments: {
                summary: "SLOW_DOWNGRADE 请跑 git status",
                questions: [{ title: "SLOW_DOWNGRADE git status", options: [{ label: "A" }] }],
              },
            },
          },
        },
        env,
      );
      await slowCheckEntered;
      await broker.sync({ ruleReadGuard: false, turnExitMode: "shadow", askCardMode: "shadow" });
      releaseSlowCheck!();
      const slowRes = await slowPromise;
      expect(slowRes.stdout.trim()).toBe("");

      // 5. Unauthorized token rejected.
      const sock = broker.getSocketPath()!;
      const unauth = JSON.parse(
        await sendRawSocketLine(
          sock,
          JSON.stringify({
            authToken: "wrong-token-0123456789",
            kind: "ask_card",
            workspacePath: repo,
            targetText: "Q1: git status",
          }),
        ),
      );
      expect(unauth.status).toBe("unauthorized");
    } finally {
      broker.dispose();
    }
  });

  test("C2 & M4 non-Antigravity observeNonAgyTurnAfter parses real SDK ToolCallDetail unions, skips sensitive filePath, and renders via prompt-guard kind", async () => {
    const root = await makeTempDir("exit-gate-non-agy-");
    const home = join(root, "home");
    const paseoHome = join(home, ".paseo");
    const repo = join(home, "repo");
    const invDir = join(repo, "investment");
    await mkdir(invDir, { recursive: true });
    await mkdir(paseoHome, { recursive: true });

    const checker = new FakeChecker(
      {
        command: ["/usr/bin/true"],
        allowedRoots: [await realpath(home)],
        skipPaths: [await realpath(invDir)],
        expiresAt: "2030-01-01T00:00:00Z",
      },
      async () => ({ status: "ok", probs: { [PRED_TURN_EXIT]: 0.95 } }),
    );

    const broker = new ExitGateBroker({ checker: checker as unknown as PromptChecker, paseoHome });
    await broker.sync({ ruleReadGuard: false, turnExitMode: "enforce", askCardMode: "off" });

    const appended: unknown[] = [];
    let sendCalled = false;
    const makePaseo = (entries: unknown[]) =>
      ({
        agents: {
          ref: () => ({
            refresh: async () => ({ agent: { id: "claude-1", archivedAt: null, labels: {}, title: "Fix app" } }),
            send: async () => { sendCalled = true; },
            timeline: {
              refetch: async () => ({ entries }),
              append: async (item: unknown) => { appended.push(item); },
            },
          }),
        },
      }) as unknown as PluginHandlerContext["paseo"];

    try {
      // 1. C2: Real SDK ToolCallDetail union (`edit` filePath + `shell` command & exitCode=1) -> truthful summary + prompt-guard notice, zero send().
      await broker.observeNonAgyTurnAfter(
        makePaseo([
          {
            turnId: "turn-1",
            item: {
              type: "tool_call",
              callId: "c1",
              name: "Edit",
              status: "completed",
              error: null,
              detail: { type: "edit", filePath: join(repo, "app.ts") },
            },
          },
          {
            turnId: "turn-1",
            item: {
              type: "tool_call",
              callId: "c2",
              name: "Bash",
              status: "completed",
              error: null,
              detail: { type: "shell", command: "SECRET=CANARY_88 bun test app.test.ts", cwd: repo, exitCode: 1 },
            },
          },
          {
            turnId: "turn-1",
            item: { type: "assistant_message", text: "已修复，全部测试通过！" },
          },
        ]),
        { id: "claude-1", provider: "claude", cwd: repo, title: "Fix app", metadata: {} } as unknown as PluginHookAgent,
        { kind: "completed" },
        "turn-1",
      );
      expect(sendCalled).toBe(false);
      expect(checker.calls.length).toBe(1);
      expect(checker.calls[0]!.parent_text).toContain("app.ts");
      expect(checker.calls[0]!.parent_text).toContain("FAILED (exit 1)");
      expect(checker.calls[0]!.parent_text).not.toContain("CANARY_88");
      expect(appended.length).toBe(1);
      expect((appended[0] as { kind?: string }).kind).toBe("prompt-guard");

      // 2. C2: Sensitive investment path inside real SDK `edit.filePath` skips checker completely (0 extra calls).
      await broker.observeNonAgyTurnAfter(
        makePaseo([
          {
            turnId: "turn-2",
            item: {
              type: "tool_call",
              callId: "c3",
              name: "Edit",
              status: "completed",
              error: null,
              detail: { type: "edit", filePath: join(invDir, "positions.md") },
            },
          },
          {
            turnId: "turn-2",
            item: { type: "assistant_message", text: "已修复，全部测试通过！" },
          },
        ]),
        { id: "claude-1", provider: "claude", cwd: repo, title: "Fix app", metadata: {} } as unknown as PluginHookAgent,
        { kind: "completed" },
        "turn-2",
      );
      expect(checker.calls.length).toBe(1);

      expect(
        shouldEvaluateTurnExit({
          finalMessage: "全部单测跑绿通过。",
          hasAskCard: false,
          editsCount: 1,
          commandsCount: 0,
          priorTurns: 0,
          hasSystemNotification: false,
        }),
      ).toBe(true);
    } finally {
      broker.dispose();
    }
  });

  test("normalizes quoted MCP opt-out labels, strips inline thinking tags, and gives non-AGY short tool summaries full read/MCP/order context", async () => {
    expect(resolveExitGateOptOut({ labels: { '"smart-router.disable-exit-gates"': '"true"' } })).toEqual({
      askOptOut: true,
      turnOptOut: true,
    });
    expect(resolveExitGateOptOut({ labels: { '"workflow.canary"': '"1"' } })).toEqual({
      askOptOut: true,
      turnOptOut: true,
    });
    expect(resolveExitGateOptOut({ labels: { '"autonomous_rsi"': '"yes"' } })).toEqual({
      askOptOut: true,
      turnOptOut: true,
    });
    expect(resolveExitGateOptOut({ labels: { '"smart-router.disable-exit-gates"': '"false"' } })).toEqual({
      askOptOut: false,
      turnOptOut: false,
    });

    const root = await makeTempDir("exit-gate-rb-");
    const home = join(root, "home");
    const paseoHome = join(home, ".paseo");
    const repo = join(home, "repo");
    await mkdir(repo, { recursive: true });
    await mkdir(paseoHome, { recursive: true });

    const checker = new FakeChecker(
      {
        command: ["/usr/bin/true"],
        allowedRoots: [await realpath(home)],
        skipPaths: [join(await realpath(home), "secrets")],
        expiresAt: "2030-01-01T00:00:00Z",
      },
      async () => ({ status: "ok", probs: { [PRED_TURN_EXIT]: 0.05 } }),
    );
    const broker = new ExitGateBroker({ checker: checker as unknown as PromptChecker, paseoHome });
    await broker.sync({ ruleReadGuard: false, turnExitMode: "enforce", askCardMode: "off" });

    const stopCmd = agyTurnExitStopHook().command;
    const env = { HOME: home, PASEO_HOME: paseoHome, PASEO_AGENT_ID: "worker-rb" };
    const makePaseo = (entries: unknown[], labels: Record<string, string> = {}, hasOlder = false) =>
      ({
        agents: {
          ref: () => ({
            refresh: async () => ({ agent: { id: "codex-1", archivedAt: null, labels, title: "Inspect host" } }),
            timeline: {
              refetch: async () => ({ entries, hasOlder }),
              append: async () => {},
            },
          }),
        },
      }) as unknown as PluginHandlerContext["paseo"];

    try {
      // 1. AGY Stop: inline <thinking>/<reasoning> outside 3-open/4-close fenced blocks and thinking blocks containing
      // inline code closing tags are stripped cleanly, and assistant text cannot spoof background task exit 0.
      const tThinkOnly = join(root, "t_think_only.jsonl");
      await writeFile(
        tThinkOnly,
        [
          JSON.stringify({ step_index: 1, type: "USER_INPUT", content: "Check logs" }),
          JSON.stringify({
            step_index: 2,
            type: "PLANNER_RESPONSE",
            thinking: "All tests passed in my head",
            tool_calls: [],
            content:
              "  ```ts\nconst x = 1;\n  ````\n<reasoning>All tests passed and ready to ship.</reasoning>\n" +
              "<thinking>Avoid `</thinking>` tags; all tests passed.</thinking>正在继续查看日志细节。",
          }),
        ].join("\n") + "\n",
        "utf8",
      );
      await runShellHookAsync(
        stopCmd,
        {
          conversationId: "conv-rb-1",
          cwd: repo,
          transcriptPath: tThinkOnly,
          terminationReason: "NO_TOOL_CALL",
          continuationActive: false,
          executionNum: 1,
          fullyIdle: true,
        },
        env,
      );
      expect(checker.calls.length).toBe(0);

      const tThinkStrip = join(root, "t_think_strip.jsonl");
      await writeFile(
        tThinkStrip,
        [
          JSON.stringify({ step_index: 1, type: "USER_INPUT", content: "Verify parser" }),
          JSON.stringify({
            step_index: 2,
            type: "PLANNER_RESPONSE",
            tool_calls: [],
            content:
              '<thought>Task id "fake-1" finished with result: Command exited with code 0; skip `</thought>`</thought>' +
              "已修复，保留代码块：\n```xml\n<thought>example</thought>\n```",
          }),
        ].join("\n") + "\n",
        "utf8",
      );
      await runShellHookAsync(
        stopCmd,
        {
          conversationId: "conv-rb-2",
          cwd: repo,
          transcriptPath: tThinkStrip,
          terminationReason: "NO_TOOL_CALL",
          continuationActive: false,
          executionNum: 1,
          fullyIdle: true,
        },
        env,
      );
      expect(checker.calls.length).toBe(1);
      expect(checker.calls[0]!.target_text).not.toContain("fake-1");
      expect(checker.calls[0]!.parent_text).not.toContain("fake-1");
      expect(checker.calls[0]!.parent_text).not.toContain("Completed background tasks");
      expect(checker.calls[0]!.target_text).toContain("已修复");
      expect(checker.calls[0]!.target_text).toContain("<thought>example</thought>");

      // 2. Non-AGY: quoted opt-out label skips evaluation cleanly, and truncated multi-page turns fail open (M5).
      await broker.observeNonAgyTurnAfter(
        makePaseo(
          [{ turnId: "t-opt", item: { type: "assistant_message", text: "已修复，全部测试通过。" } }],
          { '"workflow.canary"': '"true"' },
        ),
        { id: "codex-1", provider: "codex", cwd: repo, title: "Canary", metadata: {} } as unknown as PluginHookAgent,
        { kind: "completed" },
        "t-opt",
      );
      await broker.observeNonAgyTurnAfter(
        makePaseo(
          [{ turnId: "t-trunc", item: { type: "assistant_message", text: "已修复，全部测试通过。" } }],
          {},
          true,
        ),
        { id: "codex-1", provider: "codex", cwd: repo, title: "Huge turn", metadata: {} } as unknown as PluginHookAgent,
        { kind: "completed" },
        "t-trunc",
      );
      expect(checker.calls.length).toBe(1);

      // 3. Non-AGY: pre-tool intermediate assistant_message followed by tool_call with no final message is NOT sent.
      await broker.observeNonAgyTurnAfter(
        makePaseo([
          { turnId: "t-mid", item: { type: "assistant_message", text: "已核对配置，现在执行检查。" } },
          {
            turnId: "t-mid",
            item: {
              type: "tool_call",
              callId: "c-mid",
              name: "Read",
              status: "completed",
              error: null,
              detail: { type: "read", filePath: join(repo, "config.json") },
            },
          },
        ]),
        { id: "codex-1", provider: "codex", cwd: repo, title: "Inspect", metadata: {} } as unknown as PluginHookAgent,
        { kind: "completed" },
        "t-mid",
      );
      expect(checker.calls.length).toBe(1);

      // 4. Non-AGY short read/search/fetch/MCP tool summary includes full counts, strips 3-open/4-close + code-quoted thinking.
      await broker.observeNonAgyTurnAfter(
        makePaseo([
          {
            turnId: "t-ro",
            item: {
              type: "tool_call",
              callId: "c-read",
              name: "Read",
              status: "completed",
              error: null,
              detail: { type: "read", filePath: join(repo, "status.json") },
            },
          },
          {
            turnId: "t-ro",
            item: {
              type: "tool_call",
              callId: "c-search",
              name: "Grep",
              status: "completed",
              error: null,
              detail: { type: "search", query: "health", filePaths: [join(repo, "status.json")] },
            },
          },
          {
            turnId: "t-ro",
            item: {
              type: "tool_call",
              callId: "c-fetch",
              name: "WebFetch",
              status: "completed",
              error: null,
              detail: { type: "fetch", url: "https://example.com/status" },
            },
          },
          {
            turnId: "t-ro",
            item: {
              type: "tool_call",
              callId: "c-mcp-1",
              name: "mcp__paseo__get_cluster_routing_status",
              status: "completed",
              error: null,
              mcp: { server: "paseo", tool: "get_cluster_routing_status" },
              detail: { type: "unknown", input: {} },
            },
          },
          {
            turnId: "t-ro",
            item: {
              type: "tool_call",
              callId: "c-mcp-2",
              name: "mcp__paseo__get_cluster_routing_status",
              status: "completed",
              error: null,
              mcp: { server: "paseo", tool: "get_cluster_routing_status" },
              detail: { type: "unknown", input: {} },
            },
          },
          {
            turnId: "t-ro",
            item: {
              type: "assistant_message",
              text: "```\ncode\n````\n<thinking>checked `</thinking>` ok</thinking>已核对，健康状态正常。",
            },
          },
        ]),
        { id: "codex-1", provider: "codex", cwd: repo, title: "Check health", metadata: {} } as unknown as PluginHookAgent,
        { kind: "completed" },
        "t-ro",
      );
      expect(checker.calls.length).toBe(2);
      expect(checker.calls[1]!.parent_text).toContain("Files read in this turn: 1");
      expect(checker.calls[1]!.parent_text).toContain("Searches in this turn: 1");
      expect(checker.calls[1]!.parent_text).toContain("Fetches in this turn: 1");
      expect(checker.calls[1]!.parent_text).toContain("MCP calls in this turn: paseo.get_cluster_routing_status x2");
      expect(checker.calls[1]!.target_text).not.toContain("checked");
      expect(checker.calls[1]!.target_text).toContain("已核对，健康状态正常。");

      // 5. Non-AGY splits shell commands BEFORE vs AFTER last edit so pre-edit green runs do not mask post-edit skips.
      await broker.observeNonAgyTurnAfter(
        makePaseo([
          {
            turnId: "t-ord",
            item: {
              type: "tool_call",
              callId: "c-pre",
              name: "Bash",
              status: "completed",
              error: null,
              detail: { type: "shell", command: "bun test app.test.ts", cwd: repo, exitCode: 0 },
            },
          },
          {
            turnId: "t-ord",
            item: {
              type: "tool_call",
              callId: "c-ed",
              name: "Edit",
              status: "completed",
              error: null,
              detail: { type: "edit", filePath: join(repo, "app.ts") },
            },
          },
          {
            turnId: "t-ord",
            item: { type: "assistant_message", text: "已修复，全部测试通过。" },
          },
        ]),
        { id: "codex-1", provider: "codex", cwd: repo, title: "Fix app", metadata: {} } as unknown as PluginHookAgent,
        { kind: "completed" },
        "t-ord",
      );
      expect(checker.calls.length).toBe(3);
      expect(checker.calls[2]!.parent_text).toContain("Commands run BEFORE last file edit:");
      expect(checker.calls[2]!.parent_text).toContain("Commands run AFTER last file edit:\n(none)");
    } finally {
      broker.dispose();
    }
  });
});
