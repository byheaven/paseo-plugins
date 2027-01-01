import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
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

  test("unlocks sensitive required rule paths across partial reads, symlinks, compaction, and config changes with zero plaintext path leakage", async () => {
    const root = await makeTempDir("rule-guard-sensitive-");
    const home = join(root, "home");
    const paseoHome = join(home, ".paseo");
    const vault = join(home, "vault");
    const invDir = join(vault, "pages", "projects", "investment");
    const taxDir = join(vault, "pages", "projects", "tax");
    const linksDir = join(home, "links");

    const dailySop = join(invDir, "investment-daily-sop.md");
    const fullReviewSop = join(invDir, "investment-full-review-sop.md");
    const positionsFile = join(invDir, "positions.md");
    const secretsFile = join(invDir, "secrets.env");
    const taxSop = join(taxDir, "tax-filing-sop.md");
    const taxTarget = join(taxDir, "return-2026.md");
    const dailySopLink = join(linksDir, "daily-sop-link.md");
    const fullReviewLink = join(linksDir, "full-review-link.md");
    const transcript = join(root, "transcript_sensitive.jsonl");

    await mkdir(join(paseoHome, "plugin-settings", "paseo-smart-router"), { recursive: true });
    await mkdir(invDir, { recursive: true });
    await mkdir(taxDir, { recursive: true });
    await mkdir(linksDir, { recursive: true });
    await writeFile(dailySop, Array.from({ length: 120 }, (_, i) => `daily sop line ${i + 1}`).join("\n") + "\n", "utf8");
    await writeFile(
      fullReviewSop,
      Array.from({ length: 80 }, (_, i) => `full review sop line ${i + 1}`).join("\n") + "\n",
      "utf8",
    );
    await writeFile(positionsFile, "# Positions\n", "utf8");
    await writeFile(secretsFile, "API_TOKEN=redacted\n", "utf8");
    await writeFile(taxSop, "tax rule line 1\ntax rule line 2\n", "utf8");
    await writeFile(taxTarget, "# Tax Return\n", "utf8");
    await symlink(dailySop, dailySopLink);
    await symlink(fullReviewSop, fullReviewLink);
    await writeFile(transcript, "", "utf8");

    const cfgPath = join(paseoHome, "plugin-settings", "paseo-smart-router", "rule-read-guard.json");
    const writeRules = async (rules: unknown[]) => {
      await writeFile(cfgPath, JSON.stringify({ version: 1, rules }), { mode: 0o600 });
      await chmod(cfgPath, 0o600);
    };
    const baseRules = [
      {
        id: "investment-sop",
        tools: ["edit_file", "write_file", "replace_file_content", "multi_replace_file_content", "write_to_file"],
        pathPatterns: ["/vault/pages/projects/investment/"],
        excludePathPatterns: ["investment-daily-sop\\.md$", "investment-full-review-sop\\.md$"],
        requiredAnyOf: [
          "~/vault/pages/projects/investment/investment-daily-sop.md",
          "~/links/full-review-link.md",
        ],
        resetOnCompaction: true,
        guidancePath: "~/vault/pages/projects/investment/investment-daily-sop.md",
      },
      {
        id: "tax-no-reset",
        tools: ["edit_file"],
        pathPatterns: ["/vault/pages/projects/tax/"],
        excludePathPatterns: ["tax-filing-sop\\.md$"],
        requiredAnyOf: ["~/vault/pages/projects/tax/tax-filing-sop.md"],
        resetOnCompaction: false,
        guidancePath: "~/vault/pages/projects/tax/tax-filing-sop.md",
      },
    ];
    await writeRules(baseRules);

    const mgr = new RuleReadGuardManager({ paseoHome, homeOverride: home });
    expect(await mgr.syncPolicy(true)).toBe(true);

    const preCmd = agyRuleReadGuardPreToolUseHook().hooks[0].command;
    const postCmd = agyExitGatesPostToolUseHook().hooks[0].command;
    const env = { HOME: home, PASEO_HOME: paseoHome, PASEO_AGENT_ID: "agent-inv" };
    const convId = "conv-sensitive-deadlock-1";
    const convHash = createHash("sha256").update(convId).digest("hex").slice(0, 24);
    const ledgerPath = join(
      paseoHome,
      "plugin-data",
      "paseo-smart-router",
      "agy-exit-gates.d",
      "ledgers",
      `${convHash}.jsonl`,
    );
    const taintFlagPath = join(
      paseoHome,
      "plugin-data",
      "paseo-smart-router",
      "agy-exit-gates.d",
      "sensitive",
      `${convHash}.flag`,
    );

    try {
      // 1. Unread sensitive target is denied; excluded SOP self-edit is allowed.
      const denyUnread = runShellHook(
        preCmd,
        {
          conversationId: convId,
          cwd: vault,
          transcriptPath: transcript,
          stepIdx: 1,
          toolCall: { id: "t1", name: "edit_file", args: { Path: positionsFile } },
        },
        env,
      );
      expect(JSON.parse(denyUnread.stdout).reason).toContain("[SR:RULE_READ_REQUIRED:investment-sop]");

      const allowExcludedSop = runShellHook(
        preCmd,
        {
          conversationId: convId,
          cwd: vault,
          transcriptPath: transcript,
          stepIdx: 1,
          toolCall: { id: "t1b", name: "edit_file", args: { Path: dailySop } },
        },
        env,
      );
      expect(allowExcludedSop.stdout.trim()).toBe("");

      // 2. Partial/windowed reads, non-zero ByteOffset, failed reads, and unrelated sensitive reads MUST NOT unlock.
      runShellHook(
        postCmd,
        {
          conversationId: convId,
          cwd: vault,
          transcriptPath: transcript,
          stepIdx: 2,
          toolCall: { id: "t2", name: "read_file", args: { Path: dailySop, StartLine: 1, EndLine: 20 } },
        },
        env,
      );
      runShellHook(
        postCmd,
        {
          conversationId: convId,
          cwd: vault,
          transcriptPath: transcript,
          stepIdx: 3,
          toolCall: { id: "t3", name: "read_file", args: { Path: dailySop, ByteOffset: 128 } },
        },
        env,
      );
      runShellHook(
        postCmd,
        {
          conversationId: convId,
          cwd: vault,
          transcriptPath: transcript,
          stepIdx: 4,
          error: `ENOENT: failed reading ${dailySop}`,
          toolCall: { id: "t4", name: "read_file", args: { Path: dailySop } },
        },
        env,
      );
      runShellHook(
        postCmd,
        {
          conversationId: convId,
          cwd: vault,
          transcriptPath: transcript,
          stepIdx: 5,
          toolCall: { id: "t5", name: "read_file", args: { Path: secretsFile } },
        },
        env,
      );
      const denyAfterBadReads = runShellHook(
        preCmd,
        {
          conversationId: convId,
          cwd: vault,
          transcriptPath: transcript,
          stepIdx: 6,
          toolCall: { id: "t6", name: "edit_file", args: { Path: positionsFile } },
        },
        env,
      );
      expect(JSON.parse(denyAfterBadReads.stdout).decision).toBe("deny");

      // 3. Full reads of sensitive required rules unlock edits (reproduces exact investment-sop deadlock on unfixed code).
      runShellHook(
        postCmd,
        {
          conversationId: convId,
          cwd: vault,
          transcriptPath: transcript,
          stepIdx: 7,
          toolCall: { id: "t7", name: "read_file", args: { Path: dailySop } },
        },
        env,
      );
      runShellHook(
        postCmd,
        {
          conversationId: convId,
          cwd: vault,
          transcriptPath: transcript,
          stepIdx: 8,
          toolCall: { id: "t8", name: "read_file", args: { Path: taxSop } },
        },
        env,
      );
      expect(
        runShellHook(
          preCmd,
          {
            conversationId: convId,
            cwd: vault,
            transcriptPath: transcript,
            stepIdx: 9,
            toolCall: { id: "t9", name: "edit_file", args: { Path: positionsFile } },
          },
          env,
        ).stdout.trim(),
      ).toBe("");
      expect(
        runShellHook(
          preCmd,
          {
            conversationId: convId,
            cwd: vault,
            transcriptPath: transcript,
            stepIdx: 9,
            toolCall: { id: "t9b", name: "edit_file", args: { Path: taxTarget } },
          },
          env,
        ).stdout.trim(),
      ).toBe("");

      // 4. Compaction CHECKPOINT at step 10 invalidates resetOnCompaction:true rule, preserves resetOnCompaction:false rule.
      await writeFile(
        transcript,
        `${JSON.stringify({ step_index: 10, type: "CHECKPOINT", status: "DONE" })}\n`,
        "utf8",
      );
      const denyAfterCompaction = runShellHook(
        preCmd,
        {
          conversationId: convId,
          cwd: vault,
          transcriptPath: transcript,
          stepIdx: 11,
          toolCall: { id: "t11", name: "edit_file", args: { Path: positionsFile } },
        },
        env,
      );
      expect(JSON.parse(denyAfterCompaction.stdout).reason).toContain("since the latest compaction");
      expect(
        runShellHook(
          preCmd,
          {
            conversationId: convId,
            cwd: vault,
            transcriptPath: transcript,
            stepIdx: 11,
            toolCall: { id: "t11b", name: "edit_file", args: { Path: taxTarget } },
          },
          env,
        ).stdout.trim(),
      ).toBe("");

      // 5. Post-compaction read via symlink to sensitive rule unlocks edit.
      runShellHook(
        postCmd,
        {
          conversationId: convId,
          cwd: vault,
          transcriptPath: transcript,
          stepIdx: 12,
          toolCall: { id: "t12", name: "read_file", args: { Path: dailySopLink } },
        },
        env,
      );
      expect(
        runShellHook(
          preCmd,
          {
            conversationId: convId,
            cwd: vault,
            transcriptPath: transcript,
            stepIdx: 13,
            toolCall: { id: "t13", name: "write_file", args: { Path: positionsFile } },
          },
          env,
        ).stdout.trim(),
      ).toBe("");

      // 6. Changing rule requiredAnyOf invalidates prior dailySop proof; reading canonical target of symlink-configured rule unlocks.
      await writeRules([
        {
          ...baseRules[0]!,
          requiredAnyOf: ["~/links/full-review-link.md"],
        },
      ]);
      expect(await mgr.syncPolicy(true)).toBe(true);
      const denyAfterRuleChange = runShellHook(
        preCmd,
        {
          conversationId: convId,
          cwd: vault,
          transcriptPath: transcript,
          stepIdx: 14,
          toolCall: { id: "t14", name: "edit_file", args: { Path: positionsFile } },
        },
        env,
      );
      expect(JSON.parse(denyAfterRuleChange.stdout).decision).toBe("deny");

      runShellHook(
        postCmd,
        {
          conversationId: convId,
          cwd: vault,
          transcriptPath: transcript,
          stepIdx: 15,
          toolCall: { id: "t15", name: "read_file", args: { Path: fullReviewSop, StartLine: 1, EndLine: 80 } },
        },
        env,
      );
      expect(
        runShellHook(
          preCmd,
          {
            conversationId: convId,
            cwd: vault,
            transcriptPath: transcript,
            stepIdx: 16,
            toolCall: { id: "t16", name: "edit_file", args: { Path: positionsFile } },
          },
          env,
        ).stdout.trim(),
      ).toBe("");

      // 7. Strict redaction invariant: zero plaintext sensitive path, filename, error path, or sensitive rule ID in ledger.
      expect(existsSync(taintFlagPath)).toBe(true);
      const ledgerRaw = await readFile(ledgerPath, "utf8");
      for (const forbidden of [
        "investment",
        "positions",
        "secrets.env",
        "tax-filing-sop",
        "tax-no-reset",
        "daily-sop-link",
        "full-review-link",
        "pages/projects",
        home,
      ]) {
        expect(ledgerRaw.toLowerCase()).not.toContain(forbidden.toLowerCase());
      }
      const rows = ledgerRaw.trim().split("\n").map((ln) => JSON.parse(ln) as Record<string, unknown>);
      for (const row of rows) {
        expect(row.sensitive).toBe(true);
        expect(row.path).toBeUndefined();
        expect(row.realPath).toBeUndefined();
        expect(row.error).toBeUndefined();
        expect(row.satisfiedRuleIds).toBeUndefined();
      }
      const secretsRow = rows.find((r) => r.id === "t5");
      expect(secretsRow).toBeDefined();
      expect(secretsRow?.pathDigests).toBeUndefined();
    } finally {
      mgr.dispose();
    }
  });

  test("all sibling rule-read-guard rules work inside a sensitive workspace without deadlocking or leaking paths", async () => {
    const root = await makeTempDir("rule-guard-siblings-");
    const home = join(root, "home");
    const paseoHome = join(home, ".paseo");
    const vault = join(home, "vault");
    const invCwd = join(vault, "pages", "projects", "investment");
    const rulesTarget = join(vault, "AI", "rules", "sample.md");
    const uiTarget = join(invCwd, "PortfolioView.tsx");
    const invTarget = join(invCwd, "notes.md");

    const skillFiles = {
      writing: join(home, ".gemini", "config", "skills", "writing-for-agents", "SKILL.md"),
      design: join(home, ".gemini", "config", "skills", "experience-design", "SKILL.md"),
      invDaily: join(invCwd, "investment-daily-sop.md"),
      invFull: join(invCwd, "investment-full-review-sop.md"),
      reader: join(vault, "pages", "projects", "workflow", "reader", "reader-daily-sop.md"),
      surge: join(home, ".agents", "skills", "surge", "SKILL.md"),
      ego: join(home, ".gemini", "antigravity-cli", "skills", "ego-browser", "SKILL.md"),
      cua: join(home, ".agents", "skills", "cua-driver", "SKILL.md"),
    };

    await mkdir(join(paseoHome, "plugin-settings", "paseo-smart-router"), { recursive: true });
    await mkdir(join(vault, "AI", "rules"), { recursive: true });
    await mkdir(invCwd, { recursive: true });
    for (const filePath of Object.values(skillFiles)) {
      await mkdir(join(filePath, ".."), { recursive: true });
      await writeFile(filePath, "# Rule\nline 2\n", "utf8");
    }
    await writeFile(rulesTarget, "# Rule Doc\n", "utf8");
    await writeFile(uiTarget, "export const PortfolioView = () => null;\n", "utf8");
    await writeFile(invTarget, "# Notes\n", "utf8");
    const transcript = join(root, "transcript_siblings.jsonl");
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
            pathPatterns: ["/vault/AI/(?:rules|skills|agents)/"],
            requiredAnyOf: ["~/.gemini/config/skills/writing-for-agents/SKILL.md"],
            resetOnCompaction: true,
            guidancePath: "~/.gemini/config/skills/writing-for-agents/SKILL.md",
          },
          {
            id: "experience-design",
            tools: ["edit_file", "write_file"],
            pathPatterns: ["\\.tsx$", "\\.css$"],
            requiredAnyOf: ["~/.gemini/config/skills/experience-design/SKILL.md"],
            resetOnCompaction: true,
            guidancePath: "~/.gemini/config/skills/experience-design/SKILL.md",
          },
          {
            id: "investment-sop",
            tools: ["edit_file", "write_file"],
            pathPatterns: ["/vault/pages/projects/investment/"],
            excludePathPatterns: ["investment-daily-sop\\.md$", "investment-full-review-sop\\.md$"],
            requiredAnyOf: [
              "~/vault/pages/projects/investment/investment-daily-sop.md",
              "~/vault/pages/projects/investment/investment-full-review-sop.md",
            ],
            resetOnCompaction: true,
            guidancePath: "~/vault/pages/projects/investment/investment-daily-sop.md",
          },
          {
            id: "reader-sop",
            tools: ["call_mcp_tool"],
            mcpServer: "readwise",
            mcpToolPatterns: ["^reader_"],
            requiredAnyOf: ["~/vault/pages/projects/workflow/reader/reader-daily-sop.md"],
            resetOnCompaction: true,
            guidancePath: "~/vault/pages/projects/workflow/reader/reader-daily-sop.md",
          },
          {
            id: "surge-cli",
            tools: ["run_command"],
            commandExecutables: ["surge-cli"],
            requiredAnyOf: ["~/.agents/skills/surge/SKILL.md"],
            resetOnCompaction: true,
            guidancePath: "~/.agents/skills/surge/SKILL.md",
          },
          {
            id: "ego-browser",
            tools: ["run_command"],
            commandExecutables: ["ego-browser"],
            excludeCommandPatterns: ["^ego-browser\\s+skill\\b"],
            requiredAnyOf: ["~/.gemini/antigravity-cli/skills/ego-browser/SKILL.md"],
            satisfiedByCommandPatterns: ["^ego-browser\\s+skill\\b"],
            resetOnCompaction: true,
            guidancePath: "~/.gemini/antigravity-cli/skills/ego-browser/SKILL.md",
            guidanceCommand: "ego-browser skill",
          },
          {
            id: "cua-driver",
            tools: ["run_command"],
            commandExecutables: ["cua-driver"],
            requiredAnyOf: ["~/.agents/skills/cua-driver/SKILL.md"],
            resetOnCompaction: true,
            guidancePath: "~/.agents/skills/cua-driver/SKILL.md",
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
    const env = { HOME: home, PASEO_HOME: paseoHome, PASEO_AGENT_ID: "agent-sib" };

    try {
      const convRead = "conv-siblings-read";
      const cases: Array<{
        readonly id: string;
        readonly skillPath: string;
        readonly toolCall: { readonly id: string; readonly name: string; readonly args: Record<string, unknown> };
      }> = [
        {
          id: "writing-for-agents",
          skillPath: skillFiles.writing,
          toolCall: { id: "g1", name: "edit_file", args: { Path: rulesTarget } },
        },
        {
          id: "investment-sop",
          skillPath: skillFiles.invDaily,
          toolCall: { id: "g2", name: "edit_file", args: { Path: invTarget } },
        },
        {
          id: "experience-design",
          skillPath: skillFiles.design,
          toolCall: { id: "g3", name: "edit_file", args: { Path: uiTarget } },
        },
        {
          id: "reader-sop",
          skillPath: skillFiles.reader,
          toolCall: {
            id: "g4",
            name: "call_mcp_tool",
            args: { ServerName: "readwise", ToolName: "reader_list_documents", Arguments: {} },
          },
        },
        {
          id: "surge-cli",
          skillPath: skillFiles.surge,
          toolCall: { id: "g5", name: "run_command", args: { CommandLine: "surge-cli status" } },
        },
        {
          id: "ego-browser",
          skillPath: skillFiles.ego,
          toolCall: { id: "g6", name: "run_command", args: { CommandLine: "ego-browser open https://example.com" } },
        },
        {
          id: "cua-driver",
          skillPath: skillFiles.cua,
          toolCall: { id: "g7", name: "run_command", args: { CommandLine: "cua-driver click 10 20" } },
        },
      ];

      let step = 1;
      for (const c of cases) {
        const denied = runShellHook(
          preCmd,
          {
            conversationId: convRead,
            cwd: invCwd,
            workspacePaths: [invCwd],
            transcriptPath: transcript,
            stepIdx: step,
            toolCall: c.toolCall,
          },
          env,
        );
        expect(JSON.parse(denied.stdout).reason).toContain(`[SR:RULE_READ_REQUIRED:${c.id}]`);

        runShellHook(
          postCmd,
          {
            conversationId: convRead,
            cwd: invCwd,
            workspacePaths: [invCwd],
            transcriptPath: transcript,
            stepIdx: step + 1,
            toolCall: { id: `call_${step + 1}`, name: "read_file", args: { Path: c.skillPath } },
          },
          env,
        );

        const allowed = runShellHook(
          preCmd,
          {
            conversationId: convRead,
            cwd: invCwd,
            workspacePaths: [invCwd],
            transcriptPath: transcript,
            stepIdx: step + 2,
            toolCall: c.toolCall,
          },
          env,
        );
        expect(allowed.stdout.trim()).toBe("");
        step += 3;
      }

      // Also verify command-satisfied rule (ego-browser) inside sensitive cwd redacts cmdSummary & satisfiedRuleIds.
      const convCmd = "conv-siblings-cmd";
      runShellHook(
        postCmd,
        {
          conversationId: convCmd,
          cwd: invCwd,
          workspacePaths: [invCwd],
          transcriptPath: transcript,
          stepIdx: 1,
          toolCall: { id: "c1", name: "run_command", args: { CommandLine: "ego-browser skill" } },
        },
        env,
      );
      expect(
        runShellHook(
          preCmd,
          {
            conversationId: convCmd,
            cwd: invCwd,
            workspacePaths: [invCwd],
            transcriptPath: transcript,
            stepIdx: 2,
            toolCall: { id: "c2", name: "run_command", args: { CommandLine: "ego-browser open https://example.com" } },
          },
          env,
        ).stdout.trim(),
      ).toBe("");

      for (const cid of [convRead, convCmd]) {
        const ch = createHash("sha256").update(cid).digest("hex").slice(0, 24);
        const lRaw = await readFile(
          join(paseoHome, "plugin-data", "paseo-smart-router", "agy-exit-gates.d", "ledgers", `${ch}.jsonl`),
          "utf8",
        );
        expect(lRaw.toLowerCase()).not.toContain("investment");
        expect(lRaw.toLowerCase()).not.toContain("ego-browser");
        expect(lRaw).not.toContain(home);
        for (const row of lRaw.trim().split("\n").map((ln) => JSON.parse(ln) as Record<string, unknown>)) {
          expect(row.sensitive).toBe(true);
          expect(row.path).toBeUndefined();
          expect(row.realPath).toBeUndefined();
          expect(row.cmdSummary).toBeUndefined();
          expect(row.satisfiedRuleIds).toBeUndefined();
        }
      }
    } finally {
      mgr.dispose();
    }
  });
});
