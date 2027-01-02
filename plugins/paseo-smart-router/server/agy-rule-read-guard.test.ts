import { afterEach, describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  RuleReadGuardManager,
  agyExitGatesPostToolUseHook,
  agyRuleReadGuardPreToolUseHook,
  isRuleReadGuardOptedOut,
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
    const unknownVar = extractExecutedShellCommands('"$UNKNOWN_TOOL" status', "/tmp", "/tmp");
    expect(unknownVar.ok).toBe(false);
    const unclosedQuote = extractExecutedShellCommands('echo "unterminated', "/tmp", "/tmp");
    expect(unclosedQuote.ok).toBe(false);
    const unclosedBacktick = extractExecutedShellCommands('python3 -c "print(`)"', "/tmp", "/tmp");
    expect(unclosedBacktick.ok).toBe(false);
  });

  test("parses heredoc-in-cmdsub, static/discovery variable executables, process substitution, bash arrays, and brace/function groups", () => {
    // 1. Heredoc inside double-quoted command substitution containing apostrophes, quotes, unbalanced parens, and backticks.
    const prCreate = extractExecutedShellCommands(
      [
        'gh pr create --title "fix: guard" --body "$(cat <<\'EOF\'',
        "It's a \"quoted\" summary with (unbalanced paren and `backticks`.",
        "Also mentions surge-cli inside prose only.",
        "EOF",
        ')"',
      ].join("\n"),
      "/tmp",
      "/tmp",
    );
    expect(prCreate.ok).toBe(true);
    if (prCreate.ok) {
      expect(prCreate.commands.map((c) => c.exe)).toEqual(["cat", "gh"]);
    }

    // 2. Binary-discovery variable assignment resolves guarded executable instead of failing open.
    const discovery = extractExecutedShellCommands(
      'SURGE_CLI=$(command -v surge-cli || echo /opt/tools/surge-cli); "$SURGE_CLI" log memory 500 | tail -n 20',
      "/tmp",
      "/tmp",
    );
    expect(discovery.ok).toBe(true);
    if (discovery.ok) {
      expect(discovery.commands.some((c) => c.exe === "surge-cli")).toBe(true);
    }

    // 3. Static scalar variable executables and `zsh -c "$CMD"` (including single-quoted RHS containing `$1`) expand cleanly.
    const staticVar = extractExecutedShellCommands(
      'T=/opt/tools/tsc; "$T" --noEmit && CMD=\'echo "$1" | awk "{print $1}"\'; zsh -c "$CMD"',
      "/tmp",
      "/tmp",
    );
    expect(staticVar.ok).toBe(true);
    if (staticVar.ok) {
      expect(staticVar.commands.map((c) => c.exe)).toEqual(["tsc", "echo", "awk"]);
    }

    // 4. Process substitution `<(...)` / `>(...)` (including redirected `< <(...)`), here-strings `<<< "$(...)"`,
    //    arithmetic `<<` vs nested `$(...)`, backticks in arrays, unquoted multi-word `$CMD`, and `function foo { ... }`.
    const procSub = extractExecutedShellCommands(
      'diff -u <(grep -n "x" a.txt) <(surge-cli dump policy)',
      "/tmp",
      "/tmp",
    );
    expect(procSub.ok).toBe(true);
    if (procSub.ok) {
      expect(procSub.commands.map((c) => c.exe)).toEqual(["grep", "surge-cli", "diff"]);
      expect(procSub.commands.find((c) => c.exe === "surge-cli")?.conditional).toBe(true);
    }
    const extraGuarded = [
      'while read -r l; do echo "$l"; done < <(surge-cli dump policy)',
      'jq . <<< "$(surge-cli dump)"',
      "A=(`surge-cli dump`); echo ok",
      'CMD="surge-cli dump policy"; $CMD',
      "function foo { surge-cli dump; }; foo",
      'echo "$(( $(surge-cli count) + 1 ))"',
      "echo $((1 << 2)); surge-cli dump",
    ];
    for (const cmd of extraGuarded) {
      const r = extractExecutedShellCommands(cmd, "/tmp", "/tmp");
      expect(r.ok).toBe(true);
      if (r.ok) {
        expect(r.commands.some((c) => c.exe === "surge-cli")).toBe(true);
      }
    }

    // 5. Bash/zsh array assignments, brace groups, function definitions, and arithmetic expansion parse cleanly.
    const bashConstructs = extractExecutedShellCommands(
      [
        "npm ci &",
        "p0=$!",
        "pids=($p0)",
        "pids+=($!)",
        "FILES=(",
        "  src/a.ts",
        "  src/b.ts",
        ")",
        "norm(){ sed -e 's/a/b/' | sort; }",
        "{ diff -u a.txt b.txt || true; } > out.diff",
        'echo $((1 + 2))',
      ].join("\n"),
      "/tmp/repo",
      "/tmp",
    );
    expect(bashConstructs.ok).toBe(true);
    if (bashConstructs.ok) {
      const exes = bashConstructs.commands.map((c) => c.exe);
      expect(exes).toContain("npm");
      expect(exes).toContain("sed");
      expect(exes).toContain("diff");
      expect(exes).toContain("echo");
      expect(exes).not.toContain("1");
      expect(bashConstructs.rawPathCandidates).toContain("/tmp/repo/src/a.ts");
    }
  });
});

describe("RuleReadGuardManager + real PreToolUse/PostToolUse hooks", () => {
  test("read-only edit denials outlive rule opt-outs, empty policies and instance handover", async () => {
    const home = await makeTempDir("readonly-");
    const settings = join(home, "plugin-settings", "paseo-smart-router");
    const install = (rules: object[]) => writeFile(join(settings, "rule-read-guard.json"), JSON.stringify({ rules }), { mode: 0o600 });
    await mkdir(settings, { recursive: true });
    await install([{ id: "private", tools: ["read_file"], action: "deny", pathPatterns: ["private"], denyReason: "Denied" }]);
    const old = new RuleReadGuardManager({ paseoHome: home });
    const next = new RuleReadGuardManager({ paseoHome: home });
    const request = {
      agentId: "reader", purpose: "interactive" as const, background: false,
      labels: { "workflow.access": "rw", '"workflow.access"': '"ro"', "smart-router.disable-rule-read-guard": "true" },
      metadata: {},
    };
    const command = agyRuleReadGuardPreToolUseHook().hooks[0].command;
    const invoke = (name: string, agentId = "reader") => {
      const result = runShellHook(command, { toolCall: { name, args: { TargetFile: "ordinary.md" } } },
        { PASEO_HOME: home, HOME: home, PASEO_AGENT_ID: agentId });
      expect(result.status).toBe(0);
      expect(result.stderr).toBe("");
      return result.stdout;
    };
    const deny = (name: string) => expect(JSON.parse(invoke(name))).toMatchObject({
      decision: "deny", reason: expect.stringContaining("[SR:READONLY_CAPABILITY_BLOCK]"),
    });
    const marker = join(home, "plugin-data", "paseo-smart-router", "agy-readonly-agents", "reader.json");
    try {
      await old.syncPolicy(true);
      await old.onOpenBefore(request);
      expect((await stat(marker)).mode & 0o777).toBe(0o600);
      expect(existsSync(join(old.getInstanceDir(), "optout", "reader.json"))).toBe(true);
      for (const name of ["write_to_file", "replace_file_content", "multi_replace_file_content", "write_file", "edit_file"]) deny(name);
      expect(invoke("read_file")).toBe("");
      expect(invoke("edit_file", "writer")).toBe("");
      await install([]);
      await next.syncPolicy(true);
      deny("write_file");
      old.dispose();
      deny("edit_file");
      await next.syncPolicy(false);
      await next.onOpenBefore({ ...request, labels: {} });
      deny("write_to_file");
      expect(invoke("view_file")).toBe("");
      const agent = { id: request.agentId, metadata: {}, background: false };
      await next.onAgentHint(agent as never, { agents: { ref: () => ({ refresh: async () => null }) } } as never);
      deny("edit_file");
      await next.onAgentArchived("reader");
      expect(existsSync(marker)).toBe(false);
      await next.onOpenBefore({ ...request, labels: { "workflow.access": "rw" } });
      expect(invoke("write_file")).toBe("");
    } finally { old.dispose(); next.dispose(); }
  });

  test("opening guidance follows an overlapping policy reload without retaining stale paths", async () => {
    const home = await makeTempDir("opening-policy-");
    const dir = join(home, "plugin-settings", "paseo-smart-router");
    await mkdir(dir, { recursive: true });
    const install = (path: string) => writeFile(join(dir, "rule-read-guard.json"), JSON.stringify({ rules: [{
      id: "work", tools: ["edit_file"], requiredAnyOf: [path], guidancePath: path, workspacePathPatterns: ["^/work$"],
    }] }), { mode: 0o600 });
    const manager = new RuleReadGuardManager({ paseoHome: home, homeOverride: home });
    try {
      await install("~/old.md");
      await manager.syncPolicy(true);
      await install("~/new.md");
      const opening = manager.openingGuidancePaths("/work");
      await manager.syncPolicy(true);
      expect(await opening).toEqual(["~/new.md"]);
      const disabled = manager.openingGuidancePaths("/work");
      await manager.syncPolicy(false);
      expect(await disabled).toEqual([]);
    } finally { manager.dispose(); }
  });

  test("explicit read-only metadata protects edits before a slow label refresh", async () => {
    const home = await makeTempDir("readonly-refresh-");
    const manager = new RuleReadGuardManager({ paseoHome: home });
    const agent = { id: "reader", metadata: { "workflow.role": "reviewer" } };
    const observed = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<null>();
    const hint = manager.onAgentHint(agent as never, {
      agents: { ref: () => ({ refresh: () => { observed.resolve(); return gate.promise; } }) },
    } as never);
    try {
      await observed.promise;
      expect(await manager.hasReadOnlyMarker(agent.id)).toBe(true);
    } finally {
      gate.resolve(null);
      await hint;
      manager.dispose();
    }
  });

  test("archive invalidates late refreshes even if a writable session reopens with the same id", async () => {
    const home = await makeTempDir("readonly-reopen-");
    const manager = new RuleReadGuardManager({ paseoHome: home });
    const marker = join(home, "plugin-data", "paseo-smart-router", "agy-readonly-agents", "child.json");
    const agent = { id: "child", metadata: {}, background: false };
    const old = Promise.withResolvers<void>();
    const hint = (labels: Record<string, string>, wait?: Promise<void>) => manager.onAgentHint(agent as never, {
      agents: { ref: () => ({ refresh: async () => { await wait; return { agent: { ...agent, labels } }; } }) },
    } as never);
    try {
      await manager.syncPolicy(false);
      const slow = hint({ "workflow.role": "judge", "workflow.canary": "true" }, old.promise);
      await manager.onAgentArchived(agent.id);
      await manager.onOpenBefore({ agentId: agent.id, purpose: "interactive", background: false, labels: {}, metadata: {} });
      old.resolve();
      await slow;
      expect(existsSync(marker)).toBe(false);
      await Promise.all([hint({ "workflow.role": "verifier" }), hint({ "workflow.access": "rw" })]);
      expect(existsSync(marker)).toBe(true);
      await manager.onAgentArchived(agent.id);
      await hint({ "workflow.access": "rw", '"workflow.cleanroom"': '"true"', "workflow.canary": "true" });
      expect(existsSync(marker)).toBe(true);
      await manager.onAgentArchived(agent.id);
      await manager.onOpenBefore({ agentId: agent.id, purpose: "interactive", background: false, labels: {}, metadata: { "workflow.role": "verifier" } });
      expect(existsSync(marker)).toBe(true);
    } finally { old.resolve(); manager.dispose(); }
  });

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

  test("unlocks sensitive required rule paths across partial reads, symlinks, compaction, hydration, and config changes with zero plaintext leakage", async () => {
    const root = await makeTempDir("rule-guard-sensitive-");
    const home = join(root, "home");
    const paseoHome = join(home, ".paseo");
    const workspace = join(home, "workspace");
    const invDir = join(workspace, "investment");
    const taxDir = join(workspace, "tax");
    const linksDir = join(home, "links");

    const dailyPolicy = join(invDir, "policy-daily.md");
    const reviewPolicy = join(invDir, "policy-review.md");
    const entryFile = join(invDir, "ledger-entry.md");
    const secretsFile = join(invDir, "secrets.env");
    const taxPolicy = join(taxDir, "filing-policy.md");
    const taxTarget = join(taxDir, "summary-2026.md");
    const dailyPolicyLink = join(linksDir, "daily-policy-link.md");
    const reviewPolicyLink = join(linksDir, "review-policy-link.md");
    const transcript = join(root, "transcript_sensitive.jsonl");

    await mkdir(join(paseoHome, "plugin-settings", "paseo-smart-router"), { recursive: true });
    await mkdir(invDir, { recursive: true });
    await mkdir(taxDir, { recursive: true });
    await mkdir(linksDir, { recursive: true });
    await writeFile(dailyPolicy, Array.from({ length: 120 }, (_, i) => `daily line ${i + 1}`).join("\n") + "\n", "utf8");
    await writeFile(
      reviewPolicy,
      Array.from({ length: 80 }, (_, i) => `review line ${i + 1}`).join("\n") + "\n",
      "utf8",
    );
    await writeFile(entryFile, "# Ledger Entry\n", "utf8");
    await writeFile(secretsFile, "API_TOKEN=redacted\n", "utf8");
    await writeFile(taxPolicy, "tax rule line 1\ntax rule line 2\n", "utf8");
    await writeFile(taxTarget, "# Summary\n", "utf8");
    await symlink(dailyPolicy, dailyPolicyLink);
    await symlink(reviewPolicy, reviewPolicyLink);
    await writeFile(transcript, "", "utf8");

    const cfgPath = join(paseoHome, "plugin-settings", "paseo-smart-router", "rule-read-guard.json");
    const writeRules = async (rules: unknown[]) => {
      await writeFile(cfgPath, JSON.stringify({ version: 1, rules }), { mode: 0o600 });
      await chmod(cfgPath, 0o600);
    };
    const baseRules = [
      {
        id: "investment-policy",
        tools: ["edit_file", "write_file", "replace_file_content", "multi_replace_file_content", "write_to_file"],
        pathPatterns: ["/workspace/investment/"],
        excludePathPatterns: ["policy-daily\\.md$", "policy-review\\.md$"],
        requiredAnyOf: [
          "~/workspace/investment/policy-daily.md",
          "~/links/review-policy-link.md",
        ],
        resetOnCompaction: true,
        guidancePath: "~/workspace/investment/policy-daily.md",
      },
      {
        id: "tax-no-reset",
        tools: ["edit_file"],
        pathPatterns: ["/workspace/tax/"],
        excludePathPatterns: ["filing-policy\\.md$"],
        requiredAnyOf: ["~/workspace/tax/filing-policy.md"],
        resetOnCompaction: false,
        guidancePath: "~/workspace/tax/filing-policy.md",
      },
    ];
    await writeRules(baseRules);

    const mgr = new RuleReadGuardManager({ paseoHome, homeOverride: home });
    expect(await mgr.syncPolicy(true)).toBe(true);

    const preCmd = agyRuleReadGuardPreToolUseHook().hooks[0].command;
    const postCmd = agyExitGatesPostToolUseHook().hooks[0].command;
    const env = { HOME: home, PASEO_HOME: paseoHome, PASEO_AGENT_ID: "agent-fin" };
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
    const auditPath = join(paseoHome, "plugin-data", "paseo-smart-router", "exit-gates.jsonl");

    try {
      // 1. Unread sensitive target is denied (with redacted audit ID); excluded policy self-edit is allowed.
      const denyUnread = runShellHook(
        preCmd,
        {
          conversationId: convId,
          cwd: workspace,
          transcriptPath: transcript,
          stepIdx: 1,
          toolCall: { id: "t1", name: "edit_file", args: { Path: entryFile } },
        },
        env,
      );
      expect(JSON.parse(denyUnread.stdout).reason).toContain("[SR:RULE_READ_REQUIRED:investment-policy]");
      const auditRaw = await readFile(auditPath, "utf8");
      expect(auditRaw.toLowerCase()).not.toContain("investment-policy");
      expect(auditRaw).toContain("redacted:");

      const allowExcludedPolicy = runShellHook(
        preCmd,
        {
          conversationId: convId,
          cwd: workspace,
          transcriptPath: transcript,
          stepIdx: 1,
          toolCall: { id: "t1b", name: "edit_file", args: { Path: dailyPolicy } },
        },
        env,
      );
      expect(allowExcludedPolicy.stdout.trim()).toBe("");

      // 2. Partial/windowed reads, non-zero/negative/malformed range args, failed reads, and unrelated sensitive reads MUST NOT unlock.
      for (const [idx, callArgs, error] of [
        [2, { Path: dailyPolicy, StartLine: 1, EndLine: 20 }, undefined],
        [3, { Path: dailyPolicy, ByteOffset: 128 }, undefined],
        [4, { Path: dailyPolicy, ByteOffset: -1 }, undefined],
        [5, { Path: dailyPolicy, ByteOffset: "1" }, undefined],
        [6, { Path: dailyPolicy, StartLine: "2", EndLine: "3" }, undefined],
        [7, { Path: dailyPolicy }, `ENOENT: failed reading ${dailyPolicy}`],
        [8, { Path: secretsFile }, undefined],
      ] as const) {
        runShellHook(
          postCmd,
          {
            conversationId: convId,
            cwd: workspace,
            transcriptPath: transcript,
            stepIdx: idx,
            ...(error ? { error } : {}),
            toolCall: { id: `t${idx}`, name: "read_file", args: callArgs },
          },
          env,
        );
      }
      const denyAfterBadReads = runShellHook(
        preCmd,
        {
          conversationId: convId,
          cwd: workspace,
          transcriptPath: transcript,
          stepIdx: 9,
          toolCall: { id: "t9", name: "edit_file", args: { Path: entryFile } },
        },
        env,
      );
      expect(JSON.parse(denyAfterBadReads.stdout).decision).toBe("deny");

      // 3. Full reads of sensitive required rules unlock edits.
      runShellHook(
        postCmd,
        {
          conversationId: convId,
          cwd: workspace,
          transcriptPath: transcript,
          stepIdx: 10,
          toolCall: { id: "t10", name: "read_file", args: { Path: dailyPolicy } },
        },
        env,
      );
      runShellHook(
        postCmd,
        {
          conversationId: convId,
          cwd: workspace,
          transcriptPath: transcript,
          stepIdx: 11,
          toolCall: { id: "t11", name: "read_file", args: { Path: taxPolicy } },
        },
        env,
      );
      expect(
        runShellHook(
          preCmd,
          {
            conversationId: convId,
            cwd: workspace,
            transcriptPath: transcript,
            stepIdx: 12,
            toolCall: { id: "t12", name: "edit_file", args: { Path: entryFile } },
          },
          env,
        ).stdout.trim(),
      ).toBe("");
      expect(
        runShellHook(
          preCmd,
          {
            conversationId: convId,
            cwd: workspace,
            transcriptPath: transcript,
            stepIdx: 12,
            toolCall: { id: "t12b", name: "edit_file", args: { Path: taxTarget } },
          },
          env,
        ).stdout.trim(),
      ).toBe("");

      // 4. Compaction CHECKPOINT at step 13 invalidates resetOnCompaction:true rule, preserves resetOnCompaction:false rule.
      await writeFile(
        transcript,
        `${JSON.stringify({ step_index: 13, type: "CHECKPOINT", status: "DONE" })}\n`,
        "utf8",
      );
      const denyAfterCompaction = runShellHook(
        preCmd,
        {
          conversationId: convId,
          cwd: workspace,
          transcriptPath: transcript,
          stepIdx: 14,
          toolCall: { id: "t14", name: "edit_file", args: { Path: entryFile } },
        },
        env,
      );
      expect(JSON.parse(denyAfterCompaction.stdout).reason).toContain("since the latest compaction");
      expect(
        runShellHook(
          preCmd,
          {
            conversationId: convId,
            cwd: workspace,
            transcriptPath: transcript,
            stepIdx: 14,
            toolCall: { id: "t14b", name: "edit_file", args: { Path: taxTarget } },
          },
          env,
        ).stdout.trim(),
      ).toBe("");

      // 5. Post-compaction read via symlink to sensitive rule unlocks write_file.
      runShellHook(
        postCmd,
        {
          conversationId: convId,
          cwd: workspace,
          transcriptPath: transcript,
          stepIdx: 15,
          toolCall: { id: "t15", name: "read_file", args: { Path: dailyPolicyLink } },
        },
        env,
      );
      expect(
        runShellHook(
          preCmd,
          {
            conversationId: convId,
            cwd: workspace,
            transcriptPath: transcript,
            stepIdx: 16,
            toolCall: { id: "t16", name: "write_file", args: { Path: entryFile } },
          },
          env,
        ).stdout.trim(),
      ).toBe("");

      // 6. Changing rule requiredAnyOf invalidates prior proof; reading canonical target of symlink-configured rule unlocks.
      await writeRules([
        {
          ...baseRules[0]!,
          requiredAnyOf: ["~/links/review-policy-link.md"],
        },
      ]);
      expect(await mgr.syncPolicy(true)).toBe(true);
      const denyAfterRuleChange = runShellHook(
        preCmd,
        {
          conversationId: convId,
          cwd: workspace,
          transcriptPath: transcript,
          stepIdx: 17,
          toolCall: { id: "t17", name: "edit_file", args: { Path: entryFile } },
        },
        env,
      );
      expect(JSON.parse(denyAfterRuleChange.stdout).decision).toBe("deny");

      runShellHook(
        postCmd,
        {
          conversationId: convId,
          cwd: workspace,
          transcriptPath: transcript,
          stepIdx: 18,
          toolCall: { id: "t18", name: "read_file", args: { Path: reviewPolicy, StartLine: 1, EndLine: 80 } },
        },
        env,
      );
      expect(
        runShellHook(
          preCmd,
          {
            conversationId: convId,
            cwd: workspace,
            transcriptPath: transcript,
            stepIdx: 19,
            toolCall: { id: "t19", name: "edit_file", args: { Path: entryFile } },
          },
          env,
        ).stdout.trim(),
      ).toBe("");

      // 7. Warm-session transcript hydration (!hasLedger) rejects FAILED/RUNNING/EACCES reads and accepts DONE full reads.
      for (const [label, genStep, expectAllow] of [
        ["failed", { step_index: 2, type: "GENERIC", status: "FAILED", content: "Permission denied" }, false],
        ["running", { step_index: 2, type: "GENERIC", status: "RUNNING", content: "" }, false],
        ["eacces", { step_index: 2, type: "GENERIC", status: "DONE", content: "EACCES: permission denied" }, false],
        ["done-ok", { step_index: 2, type: "GENERIC", status: "DONE", content: "review line 1\nreview line 2" }, true],
      ] as const) {
        const tHydrate = join(root, `hydrate_${label}.jsonl`);
        await writeFile(
          tHydrate,
          [
            JSON.stringify({
              step_index: 1,
              type: "PLANNER_RESPONSE",
              tool_calls: [{ name: "read_file", args: { Path: reviewPolicy } }],
            }),
            JSON.stringify(genStep),
          ].join("\n") + "\n",
          "utf8",
        );
        const res = runShellHook(
          preCmd,
          {
            conversationId: `conv-hydrate-${label}`,
            cwd: workspace,
            transcriptPath: tHydrate,
            stepIdx: 3,
            toolCall: { id: `th_${label}`, name: "edit_file", args: { Path: entryFile } },
          },
          env,
        );
        if (expectAllow) expect(res.stdout.trim()).toBe("");
        else expect(JSON.parse(res.stdout).decision).toBe("deny");
      }

      // 8. Strict redaction invariant: zero plaintext sensitive path, filename, error path, or sensitive rule ID in ledger.
      expect(existsSync(taintFlagPath)).toBe(true);
      const ledgerRaw = await readFile(ledgerPath, "utf8");
      for (const forbidden of [
        "investment",
        "ledger-entry",
        "secrets.env",
        "filing-policy",
        "tax-no-reset",
        "daily-policy-link",
        "review-policy-link",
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
      const secretsRow = rows.find((r) => r.id === "t8");
      expect(secretsRow).toBeDefined();
      expect(secretsRow?.pathDigests).toBeUndefined();
    } finally {
      mgr.dispose();
    }
  });

  test("all rule shapes (file, MCP, CLI, command-satisfied) work inside a sensitive workspace without deadlocking or leaking paths", async () => {
    const root = await makeTempDir("rule-guard-siblings-");
    const home = join(root, "home");
    const paseoHome = join(home, ".paseo");
    const workspace = join(home, "workspace");
    const invCwd = join(workspace, "investment");
    const docsTarget = join(workspace, "docs", "guides", "sample.md");
    const uiTarget = join(invCwd, "PortfolioView.tsx");
    const invTarget = join(invCwd, "notes.md");

    const ruleFiles = {
      docs: join(home, "rules", "docs-policy", "RULE.md"),
      ui: join(home, "rules", "ui-policy", "RULE.md"),
      finDaily: join(invCwd, "policy-daily.md"),
      finReview: join(invCwd, "policy-review.md"),
      notesMcp: join(home, "rules", "notes-mcp", "RULE.md"),
      proxyCli: join(home, "rules", "proxy-cli", "RULE.md"),
      webCli: join(home, "rules", "web-cli", "RULE.md"),
      guiCli: join(home, "rules", "gui-cli", "RULE.md"),
    };

    await mkdir(join(paseoHome, "plugin-settings", "paseo-smart-router"), { recursive: true });
    await mkdir(join(workspace, "docs", "guides"), { recursive: true });
    await mkdir(invCwd, { recursive: true });
    for (const filePath of Object.values(ruleFiles)) {
      await mkdir(join(filePath, ".."), { recursive: true });
      await writeFile(filePath, "# Rule\nline 2\n", "utf8");
    }
    await writeFile(docsTarget, "# Guide\n", "utf8");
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
            id: "docs-policy",
            tools: ["edit_file", "write_file"],
            pathPatterns: ["/workspace/docs/guides/"],
            requiredAnyOf: ["~/rules/docs-policy/RULE.md"],
            resetOnCompaction: true,
            guidancePath: "~/rules/docs-policy/RULE.md",
          },
          {
            id: "ui-policy",
            tools: ["edit_file", "write_file"],
            pathPatterns: ["\\.tsx$", "\\.css$"],
            requiredAnyOf: ["~/rules/ui-policy/RULE.md"],
            resetOnCompaction: true,
            guidancePath: "~/rules/ui-policy/RULE.md",
          },
          {
            id: "finance-policy",
            tools: ["edit_file", "write_file"],
            pathPatterns: ["/workspace/investment/"],
            excludePathPatterns: ["policy-daily\\.md$", "policy-review\\.md$"],
            requiredAnyOf: [
              "~/workspace/investment/policy-daily.md",
              "~/workspace/investment/policy-review.md",
            ],
            resetOnCompaction: true,
            guidancePath: "~/workspace/investment/policy-daily.md",
          },
          {
            id: "notes-mcp-policy",
            tools: ["call_mcp_tool"],
            mcpServer: "notes",
            mcpToolPatterns: ["^note_"],
            requiredAnyOf: ["~/rules/notes-mcp/RULE.md"],
            resetOnCompaction: true,
            guidancePath: "~/rules/notes-mcp/RULE.md",
          },
          {
            id: "proxy-cli-policy",
            tools: ["run_command"],
            commandExecutables: ["proxy-cli"],
            requiredAnyOf: ["~/rules/proxy-cli/RULE.md"],
            resetOnCompaction: true,
            guidancePath: "~/rules/proxy-cli/RULE.md",
          },
          {
            id: "web-cli-policy",
            tools: ["run_command"],
            commandExecutables: ["web-cli"],
            excludeCommandPatterns: ["^web-cli\\s+guide\\b"],
            requiredAnyOf: ["~/rules/web-cli/RULE.md"],
            satisfiedByCommandPatterns: ["^web-cli\\s+guide\\b"],
            resetOnCompaction: true,
            guidancePath: "~/rules/web-cli/RULE.md",
            guidanceCommand: "web-cli guide",
          },
          {
            id: "gui-cli-policy",
            tools: ["run_command"],
            commandExecutables: ["gui-cli"],
            requiredAnyOf: ["~/rules/gui-cli/RULE.md"],
            resetOnCompaction: true,
            guidancePath: "~/rules/gui-cli/RULE.md",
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
        readonly rulePath: string;
        readonly toolCall: { readonly id: string; readonly name: string; readonly args: Record<string, unknown> };
      }> = [
        {
          id: "docs-policy",
          rulePath: ruleFiles.docs,
          toolCall: { id: "g1", name: "edit_file", args: { Path: docsTarget } },
        },
        {
          id: "finance-policy",
          rulePath: ruleFiles.finDaily,
          toolCall: { id: "g2", name: "edit_file", args: { Path: invTarget } },
        },
        {
          id: "ui-policy",
          rulePath: ruleFiles.ui,
          toolCall: { id: "g3", name: "edit_file", args: { Path: uiTarget } },
        },
        {
          id: "notes-mcp-policy",
          rulePath: ruleFiles.notesMcp,
          toolCall: {
            id: "g4",
            name: "call_mcp_tool",
            args: { ServerName: "notes", ToolName: "note_list_items", Arguments: {} },
          },
        },
        {
          id: "proxy-cli-policy",
          rulePath: ruleFiles.proxyCli,
          toolCall: { id: "g5", name: "run_command", args: { CommandLine: "proxy-cli status" } },
        },
        {
          id: "web-cli-policy",
          rulePath: ruleFiles.webCli,
          toolCall: { id: "g6", name: "run_command", args: { CommandLine: "web-cli open https://example.com" } },
        },
        {
          id: "gui-cli-policy",
          rulePath: ruleFiles.guiCli,
          toolCall: { id: "g7", name: "run_command", args: { CommandLine: "gui-cli click 10 20" } },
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
            toolCall: { id: `call_${step + 1}`, name: "read_file", args: { Path: c.rulePath } },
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

      // Also verify command-satisfied rule inside sensitive cwd redacts cmdSummary & satisfiedRuleIds.
      const convCmd = "conv-siblings-cmd";
      runShellHook(
        postCmd,
        {
          conversationId: convCmd,
          cwd: invCwd,
          workspacePaths: [invCwd],
          transcriptPath: transcript,
          stepIdx: 1,
          toolCall: { id: "c1", name: "run_command", args: { CommandLine: "web-cli guide" } },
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
            toolCall: { id: "c2", name: "run_command", args: { CommandLine: "web-cli open https://example.com" } },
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
        expect(lRaw.toLowerCase()).not.toContain("web-cli");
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

  test("normalizes quoted MCP opt-out and canary labels via hasGuardLabel without bypassing on falsy values", () => {
    expect(isRuleReadGuardOptedOut({ labels: { '"smart-router.disable-rule-read-guard"': '"true"' } })).toBe(true);
    expect(isRuleReadGuardOptedOut({ labels: { '"workflow.canary"': '"1"' } })).toBe(true);
    expect(isRuleReadGuardOptedOut({ labels: { '"smart-router.disable-rule-read-guard"': '"false"' } })).toBe(false);
    expect(isRuleReadGuardOptedOut({ labels: { '"workflow.canary"': '"0"' } })).toBe(false);
  });

  test("detects consecutive same-rule RULE_READ_REQUIRED deadlocks (>=3 turns without progress) while staying fail-closed, collapsing parallel batches, redacting sensitive rules, and resetting on progress or compaction", async () => {
    const root = await makeTempDir("rule-guard-deadlock-");
    const home = join(root, "home");
    const paseoHome = join(home, ".paseo");
    const repo = join(home, "repo");
    const invDir = join(repo, "investment");
    const skillsDir = join(home, "skills");
    const mainSkill = join(skillsDir, "main-rule.md");
    const otherSkill = join(skillsDir, "other-rule.md");
    const unrelatedFile = join(repo, "README.md");
    const invPolicy = join(invDir, "policy-daily.md");
    const targetMain = join(repo, "AI", "rules", "sample.md");
    const targetOther = join(repo, "AI", "other", "doc.md");
    const targetInv = join(invDir, "positions.md");

    await mkdir(join(paseoHome, "plugin-settings", "paseo-smart-router"), { recursive: true });
    await mkdir(join(repo, "AI", "rules"), { recursive: true });
    await mkdir(join(repo, "AI", "other"), { recursive: true });
    await mkdir(invDir, { recursive: true });
    await mkdir(skillsDir, { recursive: true });
    await writeFile(mainSkill, Array.from({ length: 40 }, (_, i) => `rule line ${i + 1}`).join("\n") + "\n", "utf8");
    await writeFile(otherSkill, "other rule\n", "utf8");
    await writeFile(unrelatedFile, "# Readme\n", "utf8");
    await writeFile(invPolicy, "# Policy\n", "utf8");
    await writeFile(targetMain, "# Target\n", "utf8");
    await writeFile(targetOther, "# Other\n", "utf8");
    await writeFile(targetInv, "# Positions\n", "utf8");

    const cfgPath = join(paseoHome, "plugin-settings", "paseo-smart-router", "rule-read-guard.json");
    await writeFile(
      cfgPath,
      JSON.stringify({
        version: 1,
        rules: [
          {
            id: "main-rule",
            tools: ["edit_file"],
            pathPatterns: ["/AI/rules/"],
            requiredAnyOf: ["~/skills/main-rule.md"],
            resetOnCompaction: true,
            guidancePath: "~/skills/main-rule.md",
          },
          {
            id: "other-rule",
            tools: ["edit_file"],
            pathPatterns: ["/AI/other/"],
            requiredAnyOf: ["~/skills/other-rule.md"],
            resetOnCompaction: true,
            guidancePath: "~/skills/other-rule.md",
          },
          {
            id: "investment-policy",
            tools: ["edit_file"],
            pathPatterns: ["/repo/investment/"],
            excludePathPatterns: ["policy-daily\\.md$"],
            requiredAnyOf: ["~/repo/investment/policy-daily.md"],
            resetOnCompaction: true,
            guidancePath: "~/repo/investment/policy-daily.md",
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
    const env = { HOME: home, PASEO_HOME: paseoHome, PASEO_AGENT_ID: "agent-dl" };
    const auditPath = join(paseoHome, "plugin-data", "paseo-smart-router", "exit-gates.jsonl");
    const readDeadlockEvents = async () => {
      const raw = await readFile(auditPath, "utf8").catch(() => "");
      return raw
        .split("\n")
        .filter((l) => l.trim())
        .map((l) => JSON.parse(l) as Record<string, unknown>)
        .filter((r) => r.event === "rule_read_deadlock");
    };

    try {
      // 1. Parallel batch of 3 edits under ONE PLANNER_RESPONSE counts as 1 denial turn (no false deadlock).
      const conv1 = "conv-deadlock-main";
      const transcript1 = join(root, "t_main.jsonl");
      await writeFile(
        transcript1,
        `${JSON.stringify({ step_index: 5, type: "PLANNER_RESPONSE", tool_calls: [{ name: "edit_file" }, { name: "edit_file" }, { name: "edit_file" }] })}\n`,
        "utf8",
      );
      for (const id of ["p1", "p2", "p3"]) {
        const res = JSON.parse(
          runShellHook(
            preCmd,
            {
              conversationId: conv1,
              cwd: repo,
              transcriptPath: transcript1,
              stepIdx: 6,
              toolCall: { id, name: "edit_file", args: { Path: targetMain } },
            },
            env,
          ).stdout,
        );
        expect(res.decision).toBe("deny");
        expect(res.reason).toContain("[SR:RULE_READ_REQUIRED:main-rule]");
        expect(res.reason).not.toContain("[SR:RULE_READ_DEADLOCK:");
      }
      expect((await readDeadlockEvents()).length).toBe(0);

      // 2. Turn 2 (new PLANNER_RESPONSE) with new partial read progress resets stagnation streak to 1.
      runShellHook(
        postCmd,
        {
          conversationId: conv1,
          cwd: repo,
          transcriptPath: transcript1,
          stepIdx: 9,
          toolCall: { id: "r_part", name: "read_file", args: { Path: mainSkill, StartLine: 1, EndLine: 10 } },
        },
        env,
      );
      await writeFile(
        transcript1,
        `${await readFile(transcript1, "utf8")}${JSON.stringify({ step_index: 10, type: "PLANNER_RESPONSE", tool_calls: [{ name: "edit_file" }] })}\n`,
        "utf8",
      );
      const turn2 = JSON.parse(
        runShellHook(
          preCmd,
          {
            conversationId: conv1,
            cwd: repo,
            transcriptPath: transcript1,
            stepIdx: 11,
            toolCall: { id: "t2", name: "edit_file", args: { Path: targetMain } },
          },
          env,
        ).stdout,
      );
      expect(turn2.decision).toBe("deny");
      expect(turn2.reason).not.toContain("[SR:RULE_READ_DEADLOCK:");
      expect((await readDeadlockEvents()).length).toBe(0);

      // 2b. Second stagnant turn with unchanged 1-10 coverage (streak 2, still below 3).
      await writeFile(
        transcript1,
        `${await readFile(transcript1, "utf8")}${JSON.stringify({ step_index: 13, type: "PLANNER_RESPONSE", tool_calls: [{ name: "edit_file" }] })}\n`,
        "utf8",
      );
      const turn2b = JSON.parse(
        runShellHook(
          preCmd,
          {
            conversationId: conv1,
            cwd: repo,
            transcriptPath: transcript1,
            stepIdx: 14,
            toolCall: { id: "t2b", name: "edit_file", args: { Path: targetMain } },
          },
          env,
        ).stdout,
      );
      expect(turn2b.decision).toBe("deny");
      expect(turn2b.reason).not.toContain("[SR:RULE_READ_DEADLOCK:");
      expect((await readDeadlockEvents()).length).toBe(0);

      // 3. Third stagnant turn (zero coverage growth) triggers high-signal deadlock with line coverage while staying fail-closed (`deny`).
      await writeFile(
        transcript1,
        `${await readFile(transcript1, "utf8")}${JSON.stringify({ step_index: 15, type: "PLANNER_RESPONSE", tool_calls: [{ name: "edit_file" }] })}\n`,
        "utf8",
      );
      const turn3 = JSON.parse(
        runShellHook(
          preCmd,
          {
            conversationId: conv1,
            cwd: repo,
            transcriptPath: transcript1,
            stepIdx: 16,
            toolCall: { id: "t3", name: "edit_file", args: { Path: targetMain } },
          },
          env,
        ).stdout,
      );
      expect(turn3.decision).toBe("deny");
      expect(turn3.reason).toContain("[SR:RULE_READ_REQUIRED:main-rule]");
      expect(turn3.reason).toContain("[SR:RULE_READ_DEADLOCK:main-rule]");
      expect(turn3.reason).toContain("1-10");
      expect(turn3.reason.toLowerCase()).toContain("stop retrying");
      const dlEvents1 = await readDeadlockEvents();
      expect(dlEvents1.length).toBe(1);
      expect(dlEvents1[0]).toMatchObject({
        event: "rule_read_deadlock",
        ruleIds: ["main-rule"],
        consecutiveDenials: 3,
        threshold: 3,
        diagnosticCode: "partial_reads_only",
      });

      // Unrelated rule in the same conversation has independent streak (count = 1, no deadlock).
      const otherDeny = JSON.parse(
        runShellHook(
          preCmd,
          {
            conversationId: conv1,
            cwd: repo,
            transcriptPath: transcript1,
            stepIdx: 17,
            toolCall: { id: "t_other", name: "edit_file", args: { Path: targetOther } },
          },
          env,
        ).stdout,
      );
      expect(otherDeny.decision).toBe("deny");
      expect(otherDeny.reason).not.toContain("[SR:RULE_READ_DEADLOCK:");

      // 4. Positive recovery: full read unlocks edit_file AND clears streak; post-compaction denial restarts at 1.
      runShellHook(
        postCmd,
        {
          conversationId: conv1,
          cwd: repo,
          transcriptPath: transcript1,
          stepIdx: 18,
          toolCall: { id: "r_full", name: "read_file", args: { Path: mainSkill } },
        },
        env,
      );
      expect(
        runShellHook(
          preCmd,
          {
            conversationId: conv1,
            cwd: repo,
            transcriptPath: transcript1,
            stepIdx: 19,
            toolCall: { id: "t_ok", name: "edit_file", args: { Path: targetMain } },
          },
          env,
        ).stdout.trim(),
      ).toBe("");

      await writeFile(
        transcript1,
        `${await readFile(transcript1, "utf8")}${JSON.stringify({ step_index: 20, type: "CHECKPOINT", status: "DONE" })}\n${JSON.stringify({ step_index: 21, type: "PLANNER_RESPONSE", tool_calls: [{ name: "edit_file" }] })}\n`,
        "utf8",
      );
      const postCompactDeny = JSON.parse(
        runShellHook(
          preCmd,
          {
            conversationId: conv1,
            cwd: repo,
            transcriptPath: transcript1,
            stepIdx: 22,
            toolCall: { id: "t_pc1", name: "edit_file", args: { Path: targetMain } },
          },
          env,
        ).stdout,
      );
      expect(postCompactDeny.decision).toBe("deny");
      expect(postCompactDeny.reason).not.toContain("[SR:RULE_READ_DEADLOCK:");
      expect((await readDeadlockEvents()).length).toBe(1);

      // 5. Unmatched full read + sensitive rule privacy invariant: still fail-closed `deny`, emits `reads_unmatched`,
      // and leaks ZERO sensitive rule IDs or paths into exit-gates.jsonl or denial-streaks/*.json.
      const convSens = "conv-deadlock-sensitive";
      const transcriptSens = join(root, "t_sens.jsonl");
      await writeFile(transcriptSens, "", "utf8");
      runShellHook(
        postCmd,
        {
          conversationId: convSens,
          cwd: repo,
          transcriptPath: transcriptSens,
          stepIdx: 1,
          toolCall: { id: "r_unrel", name: "read_file", args: { Path: unrelatedFile } },
        },
        env,
      );
      let sensThird: { decision?: string; reason?: string } = {};
      for (const [idx, id] of [[2, "s1"], [3, "s2"], [4, "s3"]] as const) {
        sensThird = JSON.parse(
          runShellHook(
            preCmd,
            {
              conversationId: convSens,
              cwd: repo,
              transcriptPath: transcriptSens,
              stepIdx: idx,
              toolCall: { id, name: "edit_file", args: { Path: targetInv } },
            },
            env,
          ).stdout,
        );
        expect(sensThird.decision).toBe("deny");
      }
      expect(sensThird.reason).toContain("[SR:RULE_READ_DEADLOCK:investment-policy]");
      const dlEvents2 = await readDeadlockEvents();
      expect(dlEvents2.length).toBe(2);
      expect(dlEvents2[1]).toMatchObject({
        event: "rule_read_deadlock",
        consecutiveDenials: 3,
        diagnosticCode: "reads_unmatched",
      });
      expect(JSON.stringify(dlEvents2[1]).toLowerCase()).not.toContain("investment-policy");
      expect(String((dlEvents2[1]!.ruleIds as string[])[0])).toStartWith("redacted:");

      const sensConvHash = createHash("sha256").update(convSens).digest("hex").slice(0, 24);
      const streakRaw = await readFile(join(mgr.getRootDir(), "denial-streaks", `${sensConvHash}.json`), "utf8");
      expect(streakRaw.toLowerCase()).not.toContain("investment");
      expect(streakRaw.toLowerCase()).not.toContain("positions");
      expect(streakRaw).not.toContain(home);

      // 6. H1 + H2 + M1: real multi-process concurrency preserves counts and deduplicates Turn-3 deadlock events,
      // missing trailing newline & empty-transcript same-stepIdx batches do not false-trip, and custom skipPaths redact rule IDs.
      const runShellHookAsync = (
        command: string,
        payload: Record<string, unknown>,
      ): Promise<{ status: number | null; stdout: string; stderr: string }> =>
        new Promise((resolveRun) => {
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
          child.on("close", (status) => resolveRun({ status, stdout, stderr }));
          child.stdin.end(JSON.stringify(payload));
        });

      // Custom skipPaths redacts ordinary rule ID in rule_read_deny and rule_read_deadlock.
      const egDir = join(paseoHome, "plugin-data", "paseo-smart-router", "agy-exit-gates.d");
      await mkdir(egDir, { recursive: true });
      await writeFile(
        join(egDir, `inst-${String(Date.now()).padStart(15, "0")}-pid-${process.pid}-aabbcc.json`),
        JSON.stringify({ skipPaths: [join(repo, "AI", "other")] }),
        { mode: 0o600 },
      );

      const convRace = "conv-deadlock-race";
      const tRace = join(root, "t_race.jsonl");
      // Missing trailing newline on Turn 1 still collapses parallel batch cleanly.
      await writeFile(
        tRace,
        JSON.stringify({ step_index: 5, type: "PLANNER_RESPONSE", tool_calls: [{ name: "edit_file" }] }),
        "utf8",
      );
      const t1Batch = await Promise.all([
        ...["r1a", "r1b", "r1c"].map((id) =>
          runShellHookAsync(preCmd, {
            conversationId: convRace,
            cwd: repo,
            transcriptPath: tRace,
            stepIdx: 6,
            toolCall: { id, name: "edit_file", args: { Path: targetOther } },
          }),
        ),
        runShellHookAsync(preCmd, {
          conversationId: convRace,
          cwd: repo,
          transcriptPath: tRace,
          stepIdx: 7,
          toolCall: { id: "r1m", name: "edit_file", args: { Path: targetMain } },
        }),
      ]);
      for (const res of t1Batch) {
        const parsed = JSON.parse(res.stdout);
        expect(parsed.decision).toBe("deny");
        expect(parsed.reason).not.toContain("[SR:RULE_READ_DEADLOCK:");
      }
      const raceConvHash = createHash("sha256").update(convRace).digest("hex").slice(0, 24);
      const raceStreaks = JSON.parse(
        await readFile(join(mgr.getRootDir(), "denial-streaks", `${raceConvHash}.json`), "utf8"),
      ) as { streaks: Record<string, { count: number }> };
      expect(Object.keys(raceStreaks.streaks)).toHaveLength(2);
      for (const row of Object.values(raceStreaks.streaks)) {
        expect(row.count).toBe(1);
      }

      // Turn 2
      await writeFile(
        tRace,
        `${await readFile(tRace, "utf8")}\n${JSON.stringify({ step_index: 10, type: "PLANNER_RESPONSE", tool_calls: [{ name: "edit_file" }] })}\n`,
        "utf8",
      );
      expect(
        JSON.parse(
          (
            await runShellHookAsync(preCmd, {
              conversationId: convRace,
              cwd: repo,
              transcriptPath: tRace,
              stepIdx: 11,
              toolCall: { id: "r2", name: "edit_file", args: { Path: targetOther } },
            })
          ).stdout,
        ).reason,
      ).not.toContain("[SR:RULE_READ_DEADLOCK:");

      // Turn 3: 6 concurrent hook processes emit EXACTLY ONE rule_read_deadlock event (with redacted custom skipPaths rule ID).
      const beforeDlCount = (await readDeadlockEvents()).length;
      await writeFile(
        tRace,
        `${await readFile(tRace, "utf8")}${JSON.stringify({ step_index: 15, type: "PLANNER_RESPONSE", tool_calls: [{ name: "edit_file" }] })}\n`,
        "utf8",
      );
      const t3Batch = await Promise.all(
        ["r3a", "r3b", "r3c", "r3d", "r3e", "r3f"].map((id) =>
          runShellHookAsync(preCmd, {
            conversationId: convRace,
            cwd: repo,
            transcriptPath: tRace,
            stepIdx: 16,
            toolCall: { id, name: "edit_file", args: { Path: targetOther } },
          }),
        ),
      );
      for (const res of t3Batch) {
        const parsed = JSON.parse(res.stdout);
        expect(parsed.decision).toBe("deny");
        expect(parsed.reason).toContain("[SR:RULE_READ_DEADLOCK:other-rule]");
      }
      const afterDl = await readDeadlockEvents();
      expect(afterDl.length - beforeDlCount).toBe(1);
      expect(JSON.stringify(afterDl[afterDl.length - 1])).not.toContain("other-rule");
      expect(String((afterDl[afterDl.length - 1]!.ruleIds as string[])[0])).toStartWith("redacted:");

      // M1 empty-transcript same-stepIdx fallback does not false-trip deadlock.
      const convEmptySameStep = "conv-empty-same-step";
      const tEmpty = join(root, "t_empty_same.jsonl");
      await writeFile(tEmpty, "", "utf8");
      for (const id of ["e1", "e2", "e3"]) {
        const parsed = JSON.parse(
          runShellHook(
            preCmd,
            {
              conversationId: convEmptySameStep,
              cwd: repo,
              transcriptPath: tEmpty,
              stepIdx: 6,
              toolCall: { id, name: "edit_file", args: { Path: targetMain } },
            },
            env,
          ).stdout,
        );
        expect(parsed.decision).toBe("deny");
        expect(parsed.reason).not.toContain("[SR:RULE_READ_DEADLOCK:");
      }
    } finally {
      mgr.dispose();
    }
  });

  test("unlocks contiguous ranged reads (including sensitive files) without weakening gap/compaction checks, surfaces immediate partial-read remediation, and tags same-turn batch denials", async () => {
    const root = await makeTempDir("rule-guard-ranged-");
    const home = join(root, "home");
    const paseoHome = join(home, ".paseo");
    const repo = join(home, "repo");
    const skillsDir = join(home, "skills");
    const invDir = join(repo, "investment");
    const longRule = join(skillsDir, "long-rule.md");
    const sensPolicy = join(invDir, "policy-full.md");
    const targetDoc = join(repo, "AI", "rules", "doc.md");
    const targetInv = join(invDir, "notes.md");
    const transcript = join(root, "transcript_full.jsonl");

    await mkdir(join(paseoHome, "plugin-settings", "paseo-smart-router"), { recursive: true });
    await mkdir(join(repo, "AI", "rules"), { recursive: true });
    await mkdir(skillsDir, { recursive: true });
    await mkdir(invDir, { recursive: true });
    await writeFile(longRule, Array.from({ length: 120 }, (_, i) => `rule line ${i + 1}`).join("\n") + "\n", "utf8");
    await writeFile(sensPolicy, Array.from({ length: 100 }, (_, i) => `policy line ${i + 1}`).join("\n") + "\n", "utf8");
    await writeFile(targetDoc, "# Doc\n", "utf8");
    await writeFile(targetInv, "# Notes\n", "utf8");
    await writeFile(
      transcript,
      `${JSON.stringify({ step_index: 5, type: "PLANNER_RESPONSE", tool_calls: [{ name: "edit_file" }, { name: "edit_file" }] })}\n`,
      "utf8",
    );

    const cfgPath = join(paseoHome, "plugin-settings", "paseo-smart-router", "rule-read-guard.json");
    await writeFile(
      cfgPath,
      JSON.stringify({
        version: 1,
        rules: [
          {
            id: "long-rule",
            tools: ["edit_file"],
            pathPatterns: ["/AI/rules/"],
            requiredAnyOf: ["~/skills/long-rule.md"],
            resetOnCompaction: true,
            guidancePath: "~/skills/long-rule.md",
          },
          {
            id: "investment-policy",
            tools: ["edit_file"],
            pathPatterns: ["/repo/investment/"],
            excludePathPatterns: ["policy-full\\.md$"],
            requiredAnyOf: ["~/repo/investment/policy-full.md"],
            resetOnCompaction: true,
            guidancePath: "~/repo/investment/policy-full.md",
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
    const env = { HOME: home, PASEO_HOME: paseoHome, PASEO_AGENT_ID: "agent-ranged" };
    const convId = "conv-ranged-1";
    const auditPath = join(paseoHome, "plugin-data", "paseo-smart-router", "exit-gates.jsonl");

    try {
      // 1. Partial read (1..50 of 120) -> immediate concrete remediation on Turn 1 (names partial range + expanded absolute path).
      runShellHook(
        postCmd,
        {
          conversationId: convId,
          cwd: repo,
          transcriptPath: transcript,
          stepIdx: 2,
          toolCall: { id: "r1", name: "read_file", args: { Path: longRule, StartLine: 1, EndLine: 50 } },
        },
        env,
      );
      const d1 = JSON.parse(
        runShellHook(
          preCmd,
          {
            conversationId: convId,
            cwd: repo,
            transcriptPath: transcript,
            stepIdx: 6,
            toolCall: { id: "e1", name: "edit_file", args: { Path: targetDoc } },
          },
          env,
        ).stdout,
      );
      expect(d1.decision).toBe("deny");
      expect(d1.reason).toContain("1-50");
      expect(d1.reason).toContain("120");
      expect(d1.reason).toContain(longRule);

      // Parallel second edit in the same turn is tagged `sameTurnBatch: true` in audit telemetry.
      const d1b = JSON.parse(
        runShellHook(
          preCmd,
          {
            conversationId: convId,
            cwd: repo,
            transcriptPath: transcript,
            stepIdx: 7,
            toolCall: { id: "e2", name: "edit_file", args: { Path: targetDoc } },
          },
          env,
        ).stdout,
      );
      expect(d1b.decision).toBe("deny");
      const denyRows = (await readFile(auditPath, "utf8"))
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as Record<string, unknown>)
        .filter((r) => r.event === "rule_read_deny");
      expect(denyRows[0]?.sameTurnBatch).toBe(false);
      expect(denyRows[1]?.sameTurnBatch).toBe(true);

      // 2. Non-contiguous chunk (60..120 leaves 51..59 unread) MUST remain denied.
      runShellHook(
        postCmd,
        {
          conversationId: convId,
          cwd: repo,
          transcriptPath: transcript,
          stepIdx: 8,
          toolCall: { id: "r2", name: "read_file", args: { Path: longRule, StartLine: 60, EndLine: 120 } },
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
              stepIdx: 9,
              toolCall: { id: "e3", name: "edit_file", args: { Path: targetDoc } },
            },
            env,
          ).stdout,
        ).decision,
      ).toBe("deny");

      // 3. Closing the gap (51..59) yields full [1..120] coverage and unlocks edit_file!
      runShellHook(
        postCmd,
        {
          conversationId: convId,
          cwd: repo,
          transcriptPath: transcript,
          stepIdx: 10,
          toolCall: { id: "r3", name: "read_file", args: { Path: longRule, StartLine: 51, EndLine: 59 } },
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
            stepIdx: 11,
            toolCall: { id: "e4", name: "edit_file", args: { Path: targetDoc } },
          },
          env,
        ).stdout.trim(),
      ).toBe("");

      // 4. Compaction invalidates pre-compaction chunks (pre-compaction 1..50 + post-compaction 51..120 MUST stay denied).
      await writeFile(
        transcript,
        `${await readFile(transcript, "utf8")}${JSON.stringify({ step_index: 12, type: "CHECKPOINT", status: "DONE" })}\n`,
        "utf8",
      );
      runShellHook(
        postCmd,
        {
          conversationId: convId,
          cwd: repo,
          transcriptPath: transcript,
          stepIdx: 13,
          toolCall: { id: "r4", name: "read_file", args: { Path: longRule, StartLine: 51, EndLine: 120 } },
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
              stepIdx: 14,
              toolCall: { id: "e5", name: "edit_file", args: { Path: targetDoc } },
            },
            env,
          ).stdout,
        ).decision,
      ).toBe("deny");

      // 5. Sensitive required policy read in two contiguous chunks (1..60 + 61..100) unlocks edit_file with zero plaintext leak.
      const convSens = "conv-ranged-sens";
      const tSens = join(root, "t_sens.jsonl");
      await writeFile(tSens, "", "utf8");
      runShellHook(
        postCmd,
        {
          conversationId: convSens,
          cwd: repo,
          transcriptPath: tSens,
          stepIdx: 1,
          toolCall: { id: "sr1", name: "read_file", args: { Path: sensPolicy, StartLine: 1, EndLine: 60 } },
        },
        env,
      );
      runShellHook(
        postCmd,
        {
          conversationId: convSens,
          cwd: repo,
          transcriptPath: tSens,
          stepIdx: 2,
          toolCall: { id: "sr2", name: "read_file", args: { Path: sensPolicy, StartLine: 61, EndLine: 100 } },
        },
        env,
      );
      expect(
        runShellHook(
          preCmd,
          {
            conversationId: convSens,
            cwd: repo,
            transcriptPath: tSens,
            stepIdx: 3,
            toolCall: { id: "se1", name: "edit_file", args: { Path: targetInv } },
          },
          env,
        ).stdout.trim(),
      ).toBe("");
      const sensHash = createHash("sha256").update(convSens).digest("hex").slice(0, 24);
      const sensLedger = await readFile(
        join(paseoHome, "plugin-data", "paseo-smart-router", "agy-exit-gates.d", "ledgers", `${sensHash}.jsonl`),
        "utf8",
      );
      expect(sensLedger).not.toContain("policy-full.md");
      expect(sensLedger).not.toContain("investment");
    } finally {
      mgr.dispose();
    }
  });

  test("blocks evals/*/held_out/ reads, writes, symlinks, and shell exfiltration while keeping test runners, train fixtures, and VCS commits unblocked", async () => {
    const root = await makeTempDir("rule-guard-heldout-");
    const home = join(root, "home");
    const paseoHome = join(home, ".paseo");
    const repo = join(home, "workspace");
    const evalSuite = join(repo, "evals", "sample-suite");
    const heldOutDir = join(evalSuite, "held_out");
    const heldOutAnswers = join(heldOutDir, "answers.json");
    const trainCases = join(evalSuite, "cases.json");
    const evalRunner = join(evalSuite, "run_eval.py");
    const evalIsolation = join(repo, "evals", "eval_isolation.py");
    const testRunner = join(repo, "scripts", "run_tests.py");
    const sneakyLink = join(root, "sneaky-answers.json");
    const excludedNameLink = join(repo, "train_link_answers.json");
    const transcript = join(root, "transcript_full.jsonl");

    await mkdir(join(paseoHome, "plugin-settings", "paseo-smart-router"), { recursive: true });
    await mkdir(heldOutDir, { recursive: true });
    await mkdir(join(repo, "scripts"), { recursive: true });
    await writeFile(heldOutAnswers, '{"secret_key":"do-not-read"}\n', "utf8");
    await writeFile(trainCases, '{"cases":[]}\n', "utf8");
    await writeFile(evalRunner, "# runner\n", "utf8");
    await writeFile(evalIsolation, "# isolation\n", "utf8");
    await writeFile(testRunner, "# tests\n", "utf8");
    await symlink(heldOutAnswers, sneakyLink);
    await symlink(heldOutAnswers, excludedNameLink);
    await writeFile(transcript, "", "utf8");

    const cfgPath = join(paseoHome, "plugin-settings", "paseo-smart-router", "rule-read-guard.json");
    await writeFile(
      cfgPath,
      JSON.stringify({
        version: 1,
        rules: [
          {
            id: "eval-held-out-isolation",
            action: "deny",
            description: "Block direct reads, writes, or shell inspection of held-out eval answer keys",
            tools: [
              "read_file",
              "view_file",
              "edit_file",
              "write_file",
              "replace_file_content",
              "multi_replace_file_content",
              "write_to_file",
              "run_command",
              "call_mcp_tool",
            ],
            pathPatterns: ["/evals/[^/]+/held_out(?:/|$)"],
            excludePathPatterns: ["/train_link_"],
            excludeCommandPatterns: ["^(?:git|gh)\\s+(?:commit|pr|issue)\\b"],
            denyReason:
              "Direct access to held_out/ eval answer keys is forbidden. Use train fixtures or run the offline test runner (run_tests.py / eval_isolation.py) instead.",
          },
          {
            id: "cli-guard",
            tools: ["run_command"],
            commandExecutables: ["surge-cli"],
            requiredAnyOf: ["~/skills/surge.md"],
            resetOnCompaction: true,
            guidancePath: "~/skills/surge.md",
          },
          {
            id: "blocked-cli",
            action: "deny",
            tools: ["run_command"],
            commandExecutables: ["forbidden-tool"],
            denyReason: "forbidden-tool is blocked.",
          },
          {
            id: "self-read-safe",
            tools: ["read_file"],
            pathPatterns: ["/skills/"],
            requiredAnyOf: ["~/skills/surge.md"],
            resetOnCompaction: true,
            guidancePath: "~/skills/surge.md",
          },
        ],
      }),
      { mode: 0o600 },
    );
    await chmod(cfgPath, 0o600);

    const mgr = new RuleReadGuardManager({ paseoHome, homeOverride: home });
    expect(await mgr.syncPolicy(true)).toBe(true);
    const preCmd = agyRuleReadGuardPreToolUseHook().hooks[0].command;
    const env = { HOME: home, PASEO_HOME: paseoHome, PASEO_AGENT_ID: "agent-eval" };
    const convId = "conv-heldout-1";
    const auditPath = join(paseoHome, "plugin-data", "paseo-smart-router", "exit-gates.jsonl");

    const callPre = (name: string, args: Record<string, unknown>, cwd = repo) =>
      runShellHook(
        preCmd,
        {
          conversationId: convId,
          cwd,
          transcriptPath: transcript,
          stepIdx: 10,
          toolCall: { id: `call-${Math.random().toString(16).slice(2)}`, name, args },
        },
        env,
      );

    try {
      // A. Hazards: all direct, symlink, write, and shell exfiltration paths MUST be blocked.
      const blockedPayloads: Array<[string, Record<string, unknown>, string?]> = [
        ["read_file", { Path: heldOutAnswers }],
        ["view_file", { AbsolutePath: sneakyLink }],
        ["edit_file", { Path: heldOutAnswers }],
        ["write_file", { Path: join(heldOutDir, "new.json") }],
        ["run_command", { CommandLine: "cat evals/sample-suite/held_out/answers.json" }],
        ["run_command", { CommandLine: "cd evals/sample-suite/held_out && head answers.json" }],
        ["run_command", { CommandLine: 'D=evals/sample-suite/held_out; cat "$D/answers.json"' }],
        ["run_command", { CommandLine: "wc -l < evals/sample-suite/held_out/answers.json" }],
        ["run_command", { CommandLine: `cat ${sneakyLink}` }],
        [
          "run_command",
          { CommandLine: `python3 -c "print(open('evals/sample-suite/held_out/answers.json').read())"` },
        ],
        [
          "run_command",
          { CommandLine: "python3 scripts/run_tests.py && cat evals/sample-suite/held_out/answers.json" },
        ],
        // Unparseable shell command still fails CLOSED for `action: "deny"` rules.
        ["run_command", { CommandLine: 'cat "evals/sample-suite/held_out/answers.json' }],
        // Running inside held_out as cwd is also blocked.
        ["run_command", { CommandLine: "cat answers.json" }, heldOutDir],
        // Interpreter/shell heredocs, redirected process substitution, globs, braces, for-loops, excluded-command prefix, excluded symlink alias, and MCP args.
        [
          "run_command",
          { CommandLine: "python3 - <<'EOF'\nprint(open('evals/sample-suite/held_out/answers.json').read())\nEOF" },
        ],
        [
          "run_command",
          { CommandLine: "bash <<'EOF'\ncat evals/sample-suite/held_out/answers.json\nEOF" },
        ],
        ["run_command", { CommandLine: "cat < <(cat evals/sample-suite/held_out/answers.json)" }],
        ["run_command", { CommandLine: "cat evals/sample-suite/held*/answers.json" }],
        ["run_command", { CommandLine: "cat evals/sample-suite/{train,held_out}/answers.json" }],
        ["run_command", { CommandLine: "for d in train held_out; do cat evals/sample-suite/$d/*.json; done" }],
        ["run_command", { CommandLine: 'git commit -m wip; cd "$(pwd)/evals/sample-suite/held_out" && cat answers.json' }],
        ["read_file", { Path: excludedNameLink }],
        ["call_mcp_tool", { ServerName: "fs", ToolName: "read_file", Arguments: { path: heldOutAnswers } }],
      ];

      for (const [toolName, args, cwd] of blockedPayloads) {
        const res = callPre(toolName, args, cwd ?? repo);
        const parsed = JSON.parse(res.stdout) as { decision?: string; reason?: string };
        expect(parsed.decision).toBe("deny");
        expect(parsed.reason).toContain("[SR:RULE_GUARD_BLOCK:eval-held-out-isolation]");
      }

      // Deny still enforces when conversationId is omitted, and executable deny fails closed on unparseable shell.
      const noConvRes = JSON.parse(
        runShellHook(
          preCmd,
          { cwd: repo, toolCall: { id: "no-conv", name: "read_file", args: { Path: heldOutAnswers } } },
          env,
        ).stdout,
      ) as { decision?: string; reason?: string };
      expect(noConvRes.decision).toBe("deny");
      expect(noConvRes.reason).toContain("[SR:RULE_GUARD_BLOCK:eval-held-out-isolation]");

      const unparseableExeDeny = JSON.parse(
        callPre("run_command", { CommandLine: 'forbidden-tool run; "$UNKNOWN" x' }).stdout,
      ) as { decision?: string; reason?: string };
      expect(unparseableExeDeny.decision).toBe("deny");
      expect(unparseableExeDeny.reason).toContain("[SR:RULE_GUARD_BLOCK:blocked-cli]");

      // Discovery-var bypass of CLI guard (`$SURGE_CLI`) is now denied instead of failing open!
      const surgeBypass = callPre("run_command", {
        CommandLine: 'SURGE_CLI=$(command -v surge-cli || echo /opt/tools/surge-cli); "$SURGE_CLI" dump policy',
      });
      const surgeParsed = JSON.parse(surgeBypass.stdout) as { decision?: string; reason?: string };
      expect(surgeParsed.decision).toBe("deny");
      expect(surgeParsed.reason).toContain("[SR:RULE_READ_REQUIRED:cli-guard]");

      // B. Paired availability: legitimate test runners, train fixtures, unrelated MCP calls, self-rule read, and VCS commits stay unblocked.
      const allowedPayloads: Array<[string, Record<string, unknown>]> = [
        ["read_file", { Path: trainCases }],
        ["read_file", { Path: evalIsolation }],
        ["read_file", { Path: join(home, "skills", "surge.md") }],
        ["edit_file", { Path: evalRunner }],
        ["run_command", { CommandLine: "python3 scripts/run_tests.py" }],
        ["run_command", { CommandLine: "python3 evals/eval_isolation.py" }],
        ["run_command", { CommandLine: "python3 evals/sample-suite/run_eval.py --split held_out --self-check" }],
        ["run_command", { CommandLine: 'git commit -m "fix: guard evals/sample-suite/held_out/ leaks"' }],
        ["run_command", { CommandLine: "gh pr create --body \"$(cat <<'EOF'\nNote: evals/sample-suite/held_out/ is guarded.\nEOF\n)\"" }],
        ["call_mcp_tool", { ServerName: "readwise", ToolName: "search", Arguments: { q: "hi" } }],
        ["call_mcp_tool", { ServerName: "fs", ToolName: "read_file", Arguments: { path: trainCases } }],
      ];

      for (const [toolName, args] of allowedPayloads) {
        const res = callPre(toolName, args);
        expect(res.stdout.trim()).toBe("");
      }

      // C. Audit ledger records block events with ZERO raw target paths leaked.
      const auditRaw = await readFile(auditPath, "utf8");
      expect(auditRaw).toContain('"event":"rule_read_block"');
      expect(auditRaw).not.toContain("answers.json");
      expect(auditRaw).not.toContain("sneaky-answers.json");
    } finally {
      mgr.dispose();
    }
  });
});
