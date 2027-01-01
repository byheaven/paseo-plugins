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
import {
  extractExecutedShellCommands,
  isHelpOrVersionArgs,
  summarizeShellCommandSafely,
} from "./shell-commands";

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

describe("shell-commands pure extractor & C3 safe summarizer", () => {
  test("extracts executed commands through wrappers, nested shells, and command substitutions while separating conditional branches and lookups", () => {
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

    // H3: `true || ego-browser skill` marks branch conditional; `command -v` is a lookup; `echo "$(ego-browser status)"` detects inner command.
    const orBranch = extractExecutedShellCommands("true || ego-browser skill", "/tmp", "/tmp");
    expect(orBranch.ok).toBe(true);
    if (orBranch.ok) {
      const skillCmd = orBranch.commands.find((c) => c.exe === "ego-browser");
      expect(skillCmd?.conditional).toBe(true);
    }
    const lookup = extractExecutedShellCommands("command -v ego-browser", "/tmp", "/tmp");
    expect(lookup.ok).toBe(true);
    if (lookup.ok) {
      expect(lookup.commands.map((c) => c.exe)).toEqual(["command"]);
    }
    const subCmd = extractExecutedShellCommands('echo "$(ego-browser status)"', "/tmp", "/tmp");
    expect(subCmd.ok).toBe(true);
    if (subCmd.ok) {
      expect(subCmd.commands.some((c) => c.exe === "ego-browser")).toBe(true);
    }

    // C3: default-deny summarizer strips env assignments, arbitrary CLI arg values, and URLs while preserving safe verbs/test files.
    const noisy = extractExecutedShellCommands(
      "MY_SECRET=CANARY_ENV_1 mycli --flag CANARY_ARG_2 --opt=CANARY_ARG_3 https://priv.example/a && bun test server/hook.test.ts",
      "/tmp",
      "/tmp",
    );
    expect(noisy.ok).toBe(true);
    if (noisy.ok) {
      const summary = summarizeShellCommandSafely(noisy.commands);
      expect(summary).not.toContain("CANARY_ENV_1");
      expect(summary).not.toContain("CANARY_ARG_2");
      expect(summary).not.toContain("CANARY_ARG_3");
      expect(summary).not.toContain("priv.example");
      expect(summary).toContain("bun test hook.test.ts");
    }

    expect(isHelpOrVersionArgs(["--help"])).toBe(true);
    expect(isHelpOrVersionArgs(["status", "-h"])).toBe(true);
    expect(isHelpOrVersionArgs(["open", "https://example.com"])).toBe(false);
  });

  test("marks dynamic executables as unknown so Pillar 1 fails open", () => {
    const dynamic = extractExecutedShellCommands("$(echo surge-cli) status", "/tmp", "/tmp");
    expect(dynamic.ok).toBe(false);
  });
});

describe("RuleReadGuardManager + real PreToolUse/PostToolUse hooks", () => {
  test("enforces real-file fullRead, compaction reset, unconditional command proof, and append-only concurrency without caps", async () => {
    const root = await makeTempDir("rule-guard-e2e-");
    const home = join(root, "home");
    const paseoHome = join(home, ".paseo");
    const repo = join(home, "repo");
    const skillsDir = join(home, "skills");
    const longSkill = join(skillsDir, "writing-for-agents.md");
    const shortSkill = join(skillsDir, "short-rule.md");
    const symlinkSkill = join(skillsDir, "writing-link.md");
    const targetRule = join(repo, "AI", "rules", "sample.md");
    const targetShort = join(repo, "AI", "short", "doc.md");
    const transcript = join(root, "transcript_full.jsonl");

    await mkdir(join(paseoHome, "plugin-settings", "paseo-smart-router"), { recursive: true });
    await mkdir(join(repo, "AI", "rules"), { recursive: true });
    await mkdir(join(repo, "AI", "short"), { recursive: true });
    await mkdir(skillsDir, { recursive: true });
    await writeFile(longSkill, Array.from({ length: 120 }, (_, i) => `line ${i + 1}`).join("\n") + "\n", "utf8");
    await writeFile(shortSkill, "line 1\nline 2\nline 3\nline 4\n", "utf8");
    await symlink(longSkill, symlinkSkill);
    await writeFile(targetRule, "# Existing rule\n", "utf8");
    await writeFile(targetShort, "# Short target\n", "utf8");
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
            id: "short-rule",
            tools: ["edit_file"],
            pathPatterns: ["/AI/short/[^/]+\\.md$"],
            requiredAnyOf: ["~/skills/short-rule.md"],
            resetOnCompaction: true,
            guidancePath: "~/skills/short-rule.md",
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
      // 1. H4: partial read of 120-line file (1..20) stays denied; full read of 4-line file (1..4) is allowed!
      runShellHook(
        postCmd,
        {
          conversationId: convId,
          cwd: repo,
          transcriptPath: transcript,
          stepIdx: 2,
          toolCall: { id: "t_partial", name: "read_file", args: { Path: longSkill, StartLine: 1, EndLine: 20 } },
        },
        env,
      );
      const denyPartial = runShellHook(
        preCmd,
        {
          conversationId: convId,
          cwd: repo,
          transcriptPath: transcript,
          stepIdx: 3,
          toolCall: { id: "t_edit1", name: "edit_file", args: { Path: targetRule } },
        },
        env,
      );
      expect(JSON.parse(denyPartial.stdout).decision).toBe("deny");

      runShellHook(
        postCmd,
        {
          conversationId: convId,
          cwd: repo,
          transcriptPath: transcript,
          stepIdx: 4,
          toolCall: { id: "t_short", name: "read_file", args: { Path: shortSkill, StartLine: 1, EndLine: 4 } },
        },
        env,
      );
      const allowShort = runShellHook(
        preCmd,
        {
          conversationId: convId,
          cwd: repo,
          transcriptPath: transcript,
          stepIdx: 5,
          toolCall: { id: "t_edit_short", name: "edit_file", args: { Path: targetShort } },
        },
        env,
      );
      expect(allowShort.stdout.trim()).toBe("");

      // 2. Full read via symlink allows edit_file even after many unrelated reads (zero 256-entry eviction).
      runShellHook(
        postCmd,
        {
          conversationId: convId,
          cwd: repo,
          transcriptPath: transcript,
          stepIdx: 7,
          toolCall: { id: "t_full", name: "read_file", args: { Path: symlinkSkill } },
        },
        env,
      );
      const allowFull = runShellHook(
        preCmd,
        {
          conversationId: convId,
          cwd: repo,
          transcriptPath: transcript,
          stepIdx: 8,
          toolCall: { id: "t_edit2", name: "edit_file", args: { Path: targetRule } },
        },
        env,
      );
      expect(allowFull.stdout.trim()).toBe("");

      // 3. Compaction CHECKPOINT at step 10 invalidates step 7 read; step 12 post-compaction read survives.
      await writeFile(
        transcript,
        `${JSON.stringify({ step_index: 10, type: "CHECKPOINT", status: "DONE" })}\n`,
        "utf8",
      );
      const denyAfterCompaction = runShellHook(
        preCmd,
        {
          conversationId: convId,
          cwd: repo,
          transcriptPath: transcript,
          stepIdx: 11,
          toolCall: { id: "t_edit3", name: "edit_file", args: { Path: targetRule } },
        },
        env,
      );
      expect(JSON.parse(denyAfterCompaction.stdout).reason).toContain("since the latest compaction");

      runShellHook(
        postCmd,
        {
          conversationId: convId,
          cwd: repo,
          transcriptPath: transcript,
          stepIdx: 12,
          toolCall: { id: "t_re", name: "read_file", args: { Path: longSkill } },
        },
        env,
      );
      expect(
        runShellHook(
          preCmd,
          {
            conversationId: convId,
            cwd: repo,
            transcriptPath: transcript,
            stepIdx: 13,
            toolCall: { id: "t_edit4", name: "edit_file", args: { Path: targetRule } },
          },
          env,
        ).stdout.trim(),
      ).toBe("");

      // 4. H3: `true || ego-browser skill` does NOT grant satisfaction; `command -v` allowed; `echo "$(ego-browser status)"` denied; unconditional `ego-browser skill` allows.
      runShellHook(
        postCmd,
        {
          conversationId: convId,
          cwd: repo,
          transcriptPath: transcript,
          stepIdx: 14,
          toolCall: { id: "t_or", name: "run_command", args: { CommandLine: "true || ego-browser skill" } },
        },
        env,
      );
      expect(
        JSON.parse(
          runShellHook(
            preCmd,
            {
              conversationId: convId,
              cwd: repo,
              transcriptPath: transcript,
              stepIdx: 15,
              toolCall: { id: "t_sub", name: "run_command", args: { CommandLine: 'echo "$(ego-browser status)"' } },
            },
            env,
          ).stdout,
        ).decision,
      ).toBe("deny");

      expect(
        runShellHook(
          preCmd,
          {
            conversationId: convId,
            cwd: repo,
            transcriptPath: transcript,
            stepIdx: 16,
            toolCall: { id: "t_lookup", name: "run_command", args: { CommandLine: "command -v ego-browser" } },
          },
          env,
        ).stdout.trim(),
      ).toBe("");

      runShellHook(
        postCmd,
        {
          conversationId: convId,
          cwd: repo,
          transcriptPath: transcript,
          stepIdx: 17,
          toolCall: { id: "t_skill", name: "run_command", args: { CommandLine: "ego-browser skill" } },
        },
        env,
      );
      expect(
        runShellHook(
          preCmd,
          {
            conversationId: convId,
            cwd: repo,
            transcriptPath: transcript,
            stepIdx: 18,
            toolCall: { id: "t_open", name: "run_command", args: { CommandLine: "ego-browser open https://example.com" } },
          },
          env,
        ).stdout.trim(),
      ).toBe("");

      // 5. Unparseable dynamic executable fails open + audits `rule_read_unknown`; MCP trigger denies unread readwise.
      expect(
        runShellHook(
          preCmd,
          {
            conversationId: convId,
            cwd: repo,
            transcriptPath: transcript,
            stepIdx: 19,
            toolCall: { id: "t_dyn", name: "run_command", args: { CommandLine: "$(echo ego-browser) open" } },
          },
          env,
        ).stdout.trim(),
      ).toBe("");
      const auditRaw = await readFile(join(paseoHome, "plugin-data", "paseo-smart-router", "exit-gates.jsonl"), "utf8");
      expect(auditRaw).toContain('"event":"rule_read_unknown"');

      expect(
        JSON.parse(
          runShellHook(
            preCmd,
            {
              conversationId: convId,
              cwd: repo,
              transcriptPath: transcript,
              stepIdx: 20,
              toolCall: {
                id: "t_mcp",
                name: "call_mcp_tool",
                args: { ServerName: "readwise", ToolName: "reader_list_documents", Arguments: {} },
              },
            },
            env,
          ).stdout,
        ).reason,
      ).toContain("[SR:RULE_READ_REQUIRED:reader-sop]");

      // 6. H8: ensureActiveMarker racing with syncPolicy(false) never re-enables guard.
      await rm(join(mgr.getInstanceDir(), "active.enabled"), { force: true });
      await Promise.all([mgr.ensureActiveMarker(), mgr.syncPolicy(false)]);
      expect(mgr.isEnabled()).toBe(false);
    } finally {
      mgr.dispose();
    }
  });

  test("rejects world-readable private rule-read-guard.json with diagnostic warning", async () => {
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
    const warnings: string[] = [];
    expect(await loadPrivateRuleReadGuardConfig(paseoHome, home, { warn: (...a) => warnings.push(a.join(" ")) })).toBeNull();
    expect(warnings.some((w) => w.includes("refusing insecure"))).toBe(true);
    await chmod(cfgPath, 0o600);
    expect((await loadPrivateRuleReadGuardConfig(paseoHome, home))?.length).toBe(1);
  });
});
