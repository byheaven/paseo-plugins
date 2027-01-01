import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  RuleReadGuardManager,
  agyExitGatesPostToolUseHook,
  agyRuleReadGuardPreToolUseHook,
  loadPrivateRuleReadGuardConfig,
} from "./agy-rule-read-guard";
import { extractExecutedShellCommands, isHelpOrVersionArgs } from "./shell-commands";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function runShellHook(
  command: string,
  payload: Record<string, unknown>,
  env: Record<string, string | undefined>,
): { status: number | null; stdout: string; stderr: string; elapsedMs: number } {
  const t0 = performance.now();
  const res = spawnSync("/bin/sh", ["-c", command], {
    input: JSON.stringify(payload),
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      ...env,
    },
    timeout: 5_000,
  });
  return {
    status: res.status,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
    elapsedMs: performance.now() - t0,
  };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe("shell-commands pure extractor", () => {
  test("extracts executed commands through wrappers and nested shells while ignoring heredoc bodies and mentions", () => {
    const parsed = extractExecutedShellCommands(
      "env FOO=1 timeout 10 surge-cli status && rg 'surge-cli' README.md && echo ego-browser",
      "/tmp",
      "/tmp",
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.commands.map((c) => c.exe)).toEqual(["surge-cli", "rg", "echo"]);

    const nested = extractExecutedShellCommands(
      "sh -c 'cd /tmp && ego-browser open https://example.com'",
      "/tmp",
      "/tmp",
    );
    expect(nested.ok).toBe(true);
    if (!nested.ok) return;
    expect(nested.commands.map((c) => c.exe)).toEqual(["ego-browser"]);
    expect(nested.commands[0]?.cwd).toBe("/tmp");

    const heredoc = extractExecutedShellCommands(
      "cat <<'EOF'\nsurge-cli reload\nego-browser click 1\nEOF\necho done",
      "/tmp",
      "/tmp",
    );
    expect(heredoc.ok).toBe(true);
    if (!heredoc.ok) return;
    expect(heredoc.commands.map((c) => c.exe)).toEqual(["cat", "echo"]);

    expect(isHelpOrVersionArgs(["--help"])).toBe(true);
    expect(isHelpOrVersionArgs(["status", "-h"])).toBe(true);
    expect(isHelpOrVersionArgs(["open", "https://example.com"])).toBe(false);
  });

  test("marks dynamic command substitutions as unknown so Pillar 1 fails open", () => {
    const dynamic = extractExecutedShellCommands("$(echo surge-cli) status", "/tmp", "/tmp");
    expect(dynamic.ok).toBe(false);
  });
});

describe("RuleReadGuardManager + real PreToolUse/PostToolUse hooks", () => {
  test("enforces unread deny -> full read allow -> compaction CHECKPOINT reset -> post-compaction read preserved", async () => {
    const root = await makeTempDir("rule-guard-e2e-");
    const home = join(root, "home");
    const paseoHome = join(home, ".paseo");
    const repo = join(home, "repo");
    const skillsDir = join(home, "skills");
    const realSkill = join(skillsDir, "writing-for-agents.md");
    const symlinkSkill = join(skillsDir, "writing-link.md");
    const targetRule = join(repo, "AI", "rules", "sample.md");
    const transcript = join(root, "transcript_full.jsonl");

    await mkdir(join(paseoHome, "plugin-settings", "paseo-smart-router"), { recursive: true });
    await mkdir(join(repo, "AI", "rules"), { recursive: true });
    await mkdir(skillsDir, { recursive: true });
    await writeFile(realSkill, "# Writing for agents\nline2\n", "utf8");
    await symlink(realSkill, symlinkSkill);
    await writeFile(targetRule, "# Existing rule\n", "utf8");
    await writeFile(transcript, "", "utf8");

    const cfgPath = join(paseoHome, "plugin-settings", "paseo-smart-router", "rule-read-guard.json");
    await writeFile(
      cfgPath,
      JSON.stringify({
        version: 1,
        rules: [
          {
            id: "writing-for-agents",
            tools: ["edit_file", "write_file"],
            pathPatterns: ["/AI/rules/[^/]+\\.md$"],
            requiredAnyOf: ["~/skills/writing-for-agents.md"],
            resetOnCompaction: true,
            guidancePath: "~/skills/writing-for-agents.md",
          },
          {
            id: "ego-browser",
            tools: ["run_command"],
            commandExecutables: ["ego-browser"],
            excludeCommandPatterns: ["^ego-browser\\s+skill\\b"],
            requiredAnyOf: ["~/skills/ego-browser.md"],
            satisfiedByCommandPatterns: ["^ego-browser\\s+skill\\b"],
            resetOnCompaction: true,
            guidancePath: "~/skills/ego-browser.md",
            guidanceCommand: "ego-browser skill",
          },
          {
            id: "reader-sop",
            tools: ["call_mcp_tool"],
            mcpServer: "readwise",
            mcpToolPatterns: ["^reader_"],
            requiredAnyOf: ["~/skills/reader-sop.md"],
            resetOnCompaction: true,
            guidancePath: "~/skills/reader-sop.md",
          },
        ],
      }),
      { mode: 0o600 },
    );
    await chmod(cfgPath, 0o600);

    const mgr = new RuleReadGuardManager({ paseoHome, homeOverride: home });
    expect(await mgr.syncPolicy(true)).toBe(true);

    const preCmd = agyRuleReadGuardPreToolUseHook().hooks[0].command;
    const postCmd = agyExitGatesPostToolUseHook().hooks[0].command;
    const env = { HOME: home, PASEO_HOME: paseoHome, PASEO_AGENT_ID: "agent-1" };
    const convId = "conv-rule-guard-1";

    try {
      // 1. Unread edit_file is denied with exact guidance path.
      const deny1 = runShellHook(
        preCmd,
        {
          conversationId: convId,
          cwd: repo,
          transcriptPath: transcript,
          stepIdx: 2,
          toolCall: { id: "t1", name: "edit_file", args: { Path: targetRule } },
        },
        env,
      );
      expect(deny1.status).toBe(0);
      const denyJson = JSON.parse(deny1.stdout);
      expect(denyJson.decision).toBe("deny");
      expect(denyJson.reason).toContain("[SR:RULE_READ_REQUIRED:writing-for-agents]");
      expect(denyJson.reason).toContain("~/skills/writing-for-agents.md");

      // 2. Failed read_file does NOT satisfy the requirement.
      runShellHook(
        postCmd,
        {
          conversationId: convId,
          cwd: repo,
          transcriptPath: transcript,
          stepIdx: 3,
          error: "ENOENT",
          toolCall: { id: "t2", name: "read_file", args: { Path: realSkill } },
        },
        env,
      );
      const denyAfterFailedRead = runShellHook(
        preCmd,
        {
          conversationId: convId,
          cwd: repo,
          transcriptPath: transcript,
          stepIdx: 4,
          toolCall: { id: "t3", name: "edit_file", args: { Path: targetRule } },
        },
        env,
      );
      expect(JSON.parse(denyAfterFailedRead.stdout).decision).toBe("deny");

      // 3. Partial read starting deep inside the file (StartLine > 5) does NOT satisfy.
      runShellHook(
        postCmd,
        {
          conversationId: convId,
          cwd: repo,
          transcriptPath: transcript,
          stepIdx: 5,
          toolCall: { id: "t4", name: "read_file", args: { Path: realSkill, StartLine: 50, EndLine: 80 } },
        },
        env,
      );
      const denyAfterPartialRead = runShellHook(
        preCmd,
        {
          conversationId: convId,
          cwd: repo,
          transcriptPath: transcript,
          stepIdx: 6,
          toolCall: { id: "t5", name: "edit_file", args: { Path: targetRule } },
        },
        env,
      );
      expect(JSON.parse(denyAfterPartialRead.stdout).decision).toBe("deny");

      // 4. Full read via symlink resolves canonical path and allows edit_file.
      runShellHook(
        postCmd,
        {
          conversationId: convId,
          cwd: repo,
          transcriptPath: transcript,
          stepIdx: 7,
          toolCall: { id: "t6", name: "read_file", args: { Path: symlinkSkill } },
        },
        env,
      );
      const allow1 = runShellHook(
        preCmd,
        {
          conversationId: convId,
          cwd: repo,
          transcriptPath: transcript,
          stepIdx: 8,
          toolCall: { id: "t7", name: "edit_file", args: { Path: targetRule } },
        },
        env,
      );
      expect(allow1.status).toBe(0);
      expect(allow1.stdout.trim()).toBe("");

      // 5. Compaction CHECKPOINT at step 10 invalidates step 7 read.
      await writeFile(
        transcript,
        `${JSON.stringify({ step_index: 10, type: "CHECKPOINT", status: "DONE", content: "# Resuming from a compaction" })}\n`,
        "utf8",
      );
      const denyAfterCompaction = runShellHook(
        preCmd,
        {
          conversationId: convId,
          cwd: repo,
          transcriptPath: transcript,
          stepIdx: 11,
          toolCall: { id: "t8", name: "edit_file", args: { Path: targetRule } },
        },
        env,
      );
      const denyCompactJson = JSON.parse(denyAfterCompaction.stdout);
      expect(denyCompactJson.decision).toBe("deny");
      expect(denyCompactJson.reason).toContain("since the latest compaction");

      // 6. Step-indexed regression: PostToolUse read at step 12 survives even if CHECKPOINT at step 10 is newly scanned.
      const convId2 = "conv-step-index-order";
      const transcript2 = join(root, "transcript_2.jsonl");
      await writeFile(
        transcript2,
        `${JSON.stringify({ step_index: 10, type: "CHECKPOINT", status: "DONE" })}\n`,
        "utf8",
      );
      runShellHook(
        postCmd,
        {
          conversationId: convId2,
          cwd: repo,
          transcriptPath: transcript2,
          stepIdx: 12,
          toolCall: { id: "t12", name: "read_file", args: { Path: realSkill } },
        },
        env,
      );
      const allowAfterPostCompactionRead = runShellHook(
        preCmd,
        {
          conversationId: convId2,
          cwd: repo,
          transcriptPath: transcript2,
          stepIdx: 13,
          toolCall: { id: "t13", name: "edit_file", args: { Path: targetRule } },
        },
        env,
      );
      expect(allowAfterPostCompactionRead.stdout.trim()).toBe("");

      // 7. ego-browser: `ego-browser open` denied, `ego-browser --help` allowed, `ego-browser skill` self-exempt + satisfies!
      const denyBrowser = runShellHook(
        preCmd,
        {
          conversationId: convId,
          cwd: repo,
          transcriptPath: transcript,
          stepIdx: 14,
          toolCall: { id: "t14", name: "run_command", args: { CommandLine: "ego-browser open https://example.com" } },
        },
        env,
      );
      expect(JSON.parse(denyBrowser.stdout).reason).toContain("ego-browser skill");

      const allowHelp = runShellHook(
        preCmd,
        {
          conversationId: convId,
          cwd: repo,
          transcriptPath: transcript,
          stepIdx: 15,
          toolCall: { id: "t15", name: "run_command", args: { CommandLine: "ego-browser --help" } },
        },
        env,
      );
      expect(allowHelp.stdout.trim()).toBe("");

      const allowSkillCmd = runShellHook(
        preCmd,
        {
          conversationId: convId,
          cwd: repo,
          transcriptPath: transcript,
          stepIdx: 16,
          toolCall: { id: "t16", name: "run_command", args: { CommandLine: "ego-browser skill" } },
        },
        env,
      );
      expect(allowSkillCmd.stdout.trim()).toBe("");

      runShellHook(
        postCmd,
        {
          conversationId: convId,
          cwd: repo,
          transcriptPath: transcript,
          stepIdx: 16,
          toolCall: { id: "t16", name: "run_command", args: { CommandLine: "ego-browser skill" } },
        },
        env,
      );
      const allowBrowserAfterSkill = runShellHook(
        preCmd,
        {
          conversationId: convId,
          cwd: repo,
          transcriptPath: transcript,
          stepIdx: 17,
          toolCall: { id: "t17", name: "run_command", args: { CommandLine: "ego-browser open https://example.com" } },
        },
        env,
      );
      expect(allowBrowserAfterSkill.stdout.trim()).toBe("");

      // 8. Unparseable command fails open and logs `rule_read_unknown` in exit-gates.jsonl (NOT prompt-guard.jsonl).
      const unknownRes = runShellHook(
        preCmd,
        {
          conversationId: convId,
          cwd: repo,
          transcriptPath: transcript,
          stepIdx: 18,
          toolCall: { id: "t18", name: "run_command", args: { CommandLine: "$(echo ego-browser) open" } },
        },
        env,
      );
      expect(unknownRes.stdout.trim()).toBe("");
      const auditRaw = await readFile(join(paseoHome, "plugin-data", "paseo-smart-router", "exit-gates.jsonl"), "utf8");
      expect(auditRaw).toContain('"event":"rule_read_unknown"');

      // 9. MCP trigger denies unread readwise reader_* call.
      const denyMcp = runShellHook(
        preCmd,
        {
          conversationId: convId,
          cwd: repo,
          transcriptPath: transcript,
          stepIdx: 19,
          toolCall: {
            id: "t19",
            name: "call_mcp_tool",
            args: { ServerName: "readwise", ToolName: "reader_list_documents", Arguments: {} },
          },
        },
        env,
      );
      expect(JSON.parse(denyMcp.stdout).reason).toContain("[SR:RULE_READ_REQUIRED:reader-sop]");

      // 10. Opt-out & non-Paseo sessions exit cleanly without blocking.
      await mgr.onOpenBefore({
        agentId: "canary-agent",
        purpose: "interactive",
        labels: { "workflow.canary": "true" },
        metadata: {},
      });
      const canaryRes = runShellHook(
        preCmd,
        {
          conversationId: "conv-canary",
          cwd: repo,
          toolCall: { id: "tc", name: "edit_file", args: { Path: targetRule } },
        },
        { HOME: home, PASEO_HOME: paseoHome, PASEO_AGENT_ID: "canary-agent" },
      );
      expect(canaryRes.stdout.trim()).toBe("");

      const nonPaseoRes = runShellHook(
        preCmd,
        {
          conversationId: "conv-cli",
          cwd: repo,
          toolCall: { id: "tcli", name: "edit_file", args: { Path: targetRule } },
        },
        { HOME: home, PASEO_HOME: paseoHome },
      );
      expect(nonPaseoRes.stdout.trim()).toBe("");
    } finally {
      mgr.dispose();
    }
  });

  test("rejects world-readable or symlinked private rule-read-guard.json", async () => {
    const root = await makeTempDir("rule-guard-perms-");
    const home = join(root, "home");
    const paseoHome = join(home, ".paseo");
    const dir = join(paseoHome, "plugin-settings", "paseo-smart-router");
    await mkdir(dir, { recursive: true });
    const cfgPath = join(dir, "rule-read-guard.json");
    await writeFile(
      cfgPath,
      JSON.stringify({
        version: 1,
        rules: [
          {
            id: "r1",
            tools: ["edit_file"],
            pathPatterns: ["\\.md$"],
            requiredAnyOf: [join(home, "rule.md")],
            guidancePath: "~/rule.md",
          },
        ],
      }),
      { mode: 0o644 },
    );
    await chmod(cfgPath, 0o644);
    expect(await loadPrivateRuleReadGuardConfig(paseoHome, home)).toBeNull();
    await chmod(cfgPath, 0o600);
    expect((await loadPrivateRuleReadGuardConfig(paseoHome, home))?.length).toBe(1);
  });
});
