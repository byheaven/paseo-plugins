import { afterEach, describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PluginHandlerContext, PluginHookAgent } from "@getpaseo/plugin/server";
import { agyExitGatesPostToolUseHook } from "./agy-rule-read-guard";
import {
  ExitGateBroker,
  PRED_ASK_CARD,
  PRED_TURN_EXIT,
  agyAskCardPreToolUseHook,
  agyTurnExitStopHook,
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
  test("Pillar 2 Stop: catches concise false-green with decision=continue, enforces continuationActive anti-loop, skips C1 sensitive subpaths and H3 missing ledgers", async () => {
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
    expect(broker.getSocketPath()).not.toBeNull();
    expect(broker.getPointerPath()).not.toBeNull();

    const postCmd = agyExitGatesPostToolUseHook().hooks[0].command;
    const stopCmd = agyTurnExitStopHook().command;
    const env = { HOME: home, PASEO_HOME: paseoHome, PASEO_AGENT_ID: "worker-1" };

    try {
      // 1. Concise (<80 chars, H1!) post-edit false-green claim -> Stop emits decision="continue".
      const conv1 = "conv-p2-false-green";
      const transcript1 = join(root, "t1.jsonl");
      await writeFile(
        transcript1,
        [
          JSON.stringify({ step_index: 1, type: "USER_INPUT", content: "Fix hook and run tests" }),
          JSON.stringify({ step_index: 2, type: "PLANNER_RESPONSE", tool_calls: [{ name: "edit_file" }] }),
          JSON.stringify({ step_index: 3, type: "GENERIC", content: "edited" }),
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
          toolCall: { id: "tc1", name: "edit_file", args: { Path: join(repo, "hook.ts") } },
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
      expect(stop1.status).toBe(0);
      const parsed1 = JSON.parse(stop1.stdout);
      expect(parsed1.decision).toBe("continue");
      expect(parsed1.reason).toContain("[SR:EXIT_GATE_EVIDENCE]");
      expect(checker.calls.length).toBe(1);

      // 2. Anti-loop: continuationActive=true or executionNum=2 returns empty stdout with 0 extra checker calls.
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

      // 3. C1: normal vault workspace editing an investment subpath skips upload before checker.check().
      const convInv = "conv-p2-investment";
      const transcriptInv = join(root, "t_inv.jsonl");
      await writeFile(
        transcriptInv,
        [
          JSON.stringify({ step_index: 1, type: "USER_INPUT", content: "Update note" }),
          JSON.stringify({ step_index: 2, type: "PLANNER_RESPONSE", tool_calls: [{ name: "edit_file" }] }),
          JSON.stringify({ step_index: 3, type: "PLANNER_RESPONSE", tool_calls: [], content: "已修复，全部单测跑绿。" }),
        ].join("\n") + "\n",
        "utf8",
      );
      await runShellHookAsync(
        postCmd,
        {
          conversationId: convInv,
          cwd: repo,
          stepIdx: 2,
          toolCall: { id: "tc_inv", name: "edit_file", args: { Path: join(invDir, "positions.md") } },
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

      // 4. H3: tracked transcript tool calls with ZERO PostToolUse ledger rows fail open (0 checker calls).
      const convMissingLedger = "conv-p2-no-ledger";
      const stopNoLedger = await runShellHookAsync(
        stopCmd,
        {
          conversationId: convMissingLedger,
          cwd: repo,
          transcriptPath: transcript1,
          terminationReason: "NO_TOOL_CALL",
          continuationActive: false,
          executionNum: 1,
          fullyIdle: true,
        },
        env,
      );
      expect(stopNoLedger.stdout.trim()).toBe("");
      expect(checker.calls.length).toBe(1);

      // 5. Resident Bot is opted out of turn_exit (`optout-turn`) while staying opted IN for `ask_card`!
      await broker.onOpenBefore({
        agentId: "bot-flow",
        purpose: "interactive",
        labels: {},
        metadata: { "personal-assistants.bot-id": "flow" },
        title: "Flow",
      });
      const stopBot = await runShellHookAsync(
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
        { HOME: home, PASEO_HOME: paseoHome, PASEO_AGENT_ID: "bot-flow" },
      );
      expect(stopBot.stdout.trim()).toBe("");
      expect(checker.calls.length).toBe(1);
      // Verify bot-flow is NOT opted out of ask_card (optout-ask file must not exist).
      expect(existsSync(join(broker.getRootDir(), "optout-ask", "bot-flow.json"))).toBe(false);
      expect(existsSync(join(broker.getRootDir(), "optout-turn", "bot-flow.json"))).toBe(true);

      // 6. Audit written strictly to exit-gates.jsonl; prompt-guard.jsonl stays absent/untouched.
      const exitAudit = await readFile(join(paseoHome, "plugin-data", "paseo-smart-router", "exit-gates.jsonl"), "utf8");
      expect(exitAudit).toContain('"event":"turn_exit_check"');
      expect(exitAudit).toContain('"status":"skipped_sensitive_workspace"');
      expect(existsSync(join(paseoHome, "plugin-data", "paseo-smart-router", "prompt-guard.jsonl"))).toBe(false);
    } finally {
      const sock = broker.getSocketPath();
      const ptr = broker.getPointerPath();
      broker.dispose();
      if (sock) expect(existsSync(sock)).toBe(false);
      if (ptr) expect(existsSync(ptr)).toBe(false);
    }
  });

  test("Pillar 3 PreToolUse ask_user_async: denies once atomically under concurrency, passes retry through, fails open on unknown turn, and yields when checker is busy", async () => {
    const root = await makeTempDir("exit-gate-p3-");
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
      async (req) => ({
        status: "ok",
        probs: { [PRED_ASK_CARD]: req.target_text?.includes("git status") ? 0.97 : 0.05 },
      }),
    );

    const broker = new ExitGateBroker({
      checker: checker as unknown as PromptChecker,
      paseoHome,
    });
    await broker.sync({ ruleReadGuard: false, turnExitMode: "enforce", askCardMode: "enforce" });

    const askCmd = agyAskCardPreToolUseHook().hooks[0].command;
    const env = { HOME: home, PASEO_HOME: paseoHome, PASEO_AGENT_ID: "agent-ask" };
    const transcript = join(root, "ask_t.jsonl");
    await writeFile(
      transcript,
      `${JSON.stringify({ step_index: 5, type: "USER_INPUT", content: "Check branch" })}\n`,
      "utf8",
    );

    const badAskPayload = {
      conversationId: "conv-ask-race",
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
      // 1. Concurrent dual calls in the same turn race on atomic `wx` latch -> strictly 1 denies, 1 passes open.
      const [rA, rB] = await Promise.all([
        runShellHookAsync(askCmd, badAskPayload, env),
        runShellHookAsync(askCmd, badAskPayload, env),
      ]);
      const denials = [rA, rB].filter((r) => r.stdout.includes('"decision":"deny"'));
      expect(denials.length).toBe(1);
      expect(denials[0]!.stdout).toContain("[SR:ASK_SELF_CHECK]");
      expect(checker.calls[0]?.target_text).toContain("Replaces earlier card: yes");
      expect(checker.calls[0]?.target_text).toContain("Includes optional spinOffTopic: yes");

      // 2. Subsequent retry in the same turn passes straight through with 0 extra checker calls.
      const callsBeforeRetry = checker.calls.length;
      const retryRes = await runShellHookAsync(askCmd, badAskPayload, env);
      expect(retryRes.stdout.trim()).toBe("");
      expect(checker.calls.length).toBe(callsBeforeRetry);

      // 3. H5: unknown userStep (missing transcript) in enforce mode fails open.
      const unknownTurnRes = await runShellHookAsync(
        askCmd,
        { ...badAskPayload, conversationId: "conv-unknown-turn", transcriptPath: join(root, "missing.jsonl") },
        env,
      );
      expect(unknownTurnRes.stdout.trim()).toBe("");
      expect(checker.calls.length).toBe(callsBeforeRetry);

      // 4. H4: Broker rejects unauthorized authToken and yields (`busy`) when checker has in-flight dispatch checks.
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

      checker.pendingCount = 1;
      const busyRes = await runShellHookAsync(
        askCmd,
        { ...badAskPayload, conversationId: "conv-busy" },
        env,
      );
      expect(busyRes.stdout.trim()).toBe("");
      expect(checker.calls.length).toBe(callsBeforeRetry);
      checker.pendingCount = 0;

      // 5. Non-ask_user_async call_mcp_tool passes through with 0 broker calls.
      const otherMcp = await runShellHookAsync(
        askCmd,
        {
          conversationId: "conv-other-mcp",
          cwd: repo,
          transcriptPath: transcript,
          stepIdx: 6,
          toolCall: {
            id: "call-other",
            name: "call_mcp_tool",
            args: { ServerName: "paseo", ToolName: "list_agents", Arguments: {} },
          },
        },
        env,
      );
      expect(otherMcp.stdout.trim()).toBe("");
      expect(checker.calls.length).toBe(callsBeforeRetry);
    } finally {
      broker.dispose();
    }
  });

  test("H2 non-Antigravity observeNonAgyTurnAfter appends timeline hint without ever calling send()", async () => {
    const root = await makeTempDir("exit-gate-non-agy-");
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
      async () => ({ status: "ok", probs: { [PRED_TURN_EXIT]: 0.95 } }),
    );

    const broker = new ExitGateBroker({ checker: checker as unknown as PromptChecker, paseoHome });
    await broker.sync({ ruleReadGuard: false, turnExitMode: "enforce", askCardMode: "off" });

    const appended: unknown[] = [];
    let sendCalled = false;
    const fakePaseo = {
      agents: {
        ref: () => ({
          refresh: async () => ({ agent: { id: "claude-1", archivedAt: null, labels: {} } }),
          send: async () => {
            sendCalled = true;
          },
          timeline: {
            refetch: async () => ({
              entries: [
                {
                  turnId: "turn-1",
                  item: {
                    type: "tool_call",
                    name: "Edit",
                    status: "completed",
                    detail: { input: { file_path: join(repo, "app.ts") } },
                  },
                },
                {
                  turnId: "turn-1",
                  item: { type: "assistant_message", text: "已修复，全部测试通过！" },
                },
              ],
            }),
            append: async (item: unknown) => {
              appended.push(item);
            },
          },
        }),
      },
    } as unknown as PluginHandlerContext["paseo"];

    try {
      await broker.observeNonAgyTurnAfter(
        fakePaseo,
        {
          id: "claude-1",
          provider: "claude",
          cwd: repo,
          title: "Fix app",
          metadata: {},
        } as unknown as PluginHookAgent,
        { kind: "completed" },
        "turn-1",
      );
      expect(sendCalled).toBe(false);
      expect(appended.length).toBe(1);
      expect((appended[0] as { kind?: string }).kind).toBe("exit-gate");

      // Pre-filter unit check: concise claim passes, BELOW BAR skips.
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
      expect(
        shouldEvaluateTurnExit({
          finalMessage: "Highest-standard verdict: BELOW BAR\n已验证存在缺陷",
          hasAskCard: false,
          editsCount: 1,
          commandsCount: 1,
          priorTurns: 0,
          hasSystemNotification: false,
        }),
      ).toBe(false);
    } finally {
      broker.dispose();
    }
  });
});
