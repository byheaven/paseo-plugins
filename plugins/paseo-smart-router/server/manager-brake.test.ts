import { afterEach, describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import { createSmartRouterServer } from "../index.server";
import { DEFAULT_SMART_ROUTER_CONFIG, parseSmartRouterConfig } from "../shared/settings";
import { AGY_MANAGER_BRAKE_HOOK_KEY, AGY_SCHEDULE_HOOK_KEY, AgyScheduleHookManager } from "./agy-schedule-hook";
import {
  AGY_MANAGER_BRAKE_SENTINEL_DIRNAME,
  ManagerBrakeManager,
  isResidentManagerSession,
  managerBrakeToolHook,
} from "./manager-brake";

type Paseo = PluginHandlerContext["paseo"];

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

function runHook(
  command: string,
  payload: unknown,
  env: Record<string, string | undefined>,
): { status: number | null; stdout: string; stderr: string } {
  const cleanEnv: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
  };
  for (const [k, v] of Object.entries(env)) {
    if (v !== undefined) cleanEnv[k] = v;
  }
  const res = spawnSync("/bin/sh", ["-c", command], {
    input: typeof payload === "string" ? payload : JSON.stringify(payload),
    env: cleanEnv,
    encoding: "utf8",
    timeout: 5_000,
  });
  return { status: res.status, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
}

function runHookAsync(
  command: string,
  payload: unknown,
  env: Record<string, string | undefined>,
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const cleanEnv: Record<string, string> = {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
    };
    for (const [k, v] of Object.entries(env)) {
      if (v !== undefined) cleanEnv[k] = v;
    }
    const child = spawn("/bin/sh", ["-c", command], { env: cleanEnv });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr }));
    child.stdin.end(typeof payload === "string" ? payload : JSON.stringify(payload));
  });
}

async function eventually(assertion: () => Promise<void> | void, timeoutMs = 1_500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      await assertion();
      return;
    } catch (error) {
      lastError = error;
      await new Promise((r) => setTimeout(r, 15));
    }
  }
  throw lastError;
}

describe("isResidentManagerSession — authoritative resident classification", () => {
  test("matches primary resident bot, newly opened standalone bot tabs, paseo-bots, and custom bot-identity", () => {
    expect(
      isResidentManagerSession({
        metadata: { "personal-assistants.bot-id": "primary" },
        labels: {},
        background: false,
      }),
    ).toBe(true);
    expect(
      isResidentManagerSession({
        metadata: { "personal-assistants.bot-id": "bot-uuid-secondary" },
        labels: {},
        background: false,
      }),
    ).toBe(true);
    expect(
      isResidentManagerSession({
        metadata: {},
        labels: { "paseo-bots.bot": "ops" },
        background: false,
      }),
    ).toBe(true);
    expect(
      isResidentManagerSession({
        metadata: { "bot-identity.id": "custom:mgr" },
        labels: {},
        background: false,
      }),
    ).toBe(true);
  });

  test("excludes scheduled runs, children, helpers, delegations, archived, opted-out, and ordinary tasks", () => {
    // Scheduled run inside a bot workspace carries both bot-id and schedule labels
    expect(
      isResidentManagerSession({
        metadata: { "personal-assistants.bot-id": "bot-uuid-1" },
        labels: { "paseo.schedule-id": "sched-1", "paseo.schedule-run": "run-1" },
      }),
    ).toBe(false);
    expect(
      isResidentManagerSession({
        metadata: { "personal-assistants.bot-id": "bot-uuid-1", "personal-assistants.schedule-run": { runId: "r1" } },
        labels: {},
      }),
    ).toBe(false);
    // Dispatched task-owner or child with parentAgentId or parent label
    expect(
      isResidentManagerSession({
        metadata: { "personal-assistants.bot-id": "primary" },
        parentAgentId: "parent-1",
      }),
    ).toBe(false);
    expect(
      isResidentManagerSession({
        metadata: { "personal-assistants.bot-id": "primary" },
        labels: { "paseo.parent-agent-id": "parent-1" },
      }),
    ).toBe(false);
    // Helpers, delegated runs, background, internal, archived, opt-out, ordinary task
    expect(
      isResidentManagerSession({
        metadata: { "personal-assistants.memory-extractor": "primary" },
        background: true,
      }),
    ).toBe(false);
    expect(
      isResidentManagerSession({
        metadata: { "personal-assistants.delegated-bot-id": "primary", "personal-assistants.bot-id": "primary" },
      }),
    ).toBe(false);
    expect(
      isResidentManagerSession({
        metadata: { "personal-assistants.bot-id": "primary" },
        background: true,
      }),
    ).toBe(false);
    expect(
      isResidentManagerSession({
        metadata: { "personal-assistants.bot-id": "primary" },
        internal: true,
      }),
    ).toBe(false);
    expect(
      isResidentManagerSession({
        metadata: { "personal-assistants.bot-id": "primary" },
        archivedAt: "2026-12-25T00:00:00Z",
      }),
    ).toBe(false);
    expect(
      isResidentManagerSession({
        metadata: { "personal-assistants.bot-id": "primary", "smart-router.disableManagerBrake": true },
      }),
    ).toBe(false);
    expect(
      isResidentManagerSession({
        metadata: { "personal-assistants.bot-id": "primary" },
        labels: { "smart-router.disable-manager-brake": "true" },
      }),
    ).toBe(false);
    // Quoted MCP opt-out and schedule labels normalize cleanly without allowing falsy values to bypass brake.
    expect(
      isResidentManagerSession({
        metadata: { "personal-assistants.bot-id": "primary" },
        labels: { '"smart-router.disable-manager-brake"': '"true"' },
      }),
    ).toBe(false);
    expect(
      isResidentManagerSession({
        metadata: { "personal-assistants.bot-id": "primary" },
        labels: { '"paseo.schedule-id"': '"sched-1"' },
      }),
    ).toBe(false);
    expect(
      isResidentManagerSession({
        metadata: { "personal-assistants.bot-id": "primary" },
        labels: { '"smart-router.disable-manager-brake"': '"false"' },
      }),
    ).toBe(true);
    expect(isResidentManagerSession({ metadata: {}, labels: {} })).toBe(false);
  });
});

describe("ManagerBrake PreToolUse enforcement — write boundary, command mutations, and turn budget", () => {
  async function setupEnv(policyOverrides?: { maxShellCallsPerTurn?: number }) {
    const home = await makeTempDir("mgr-brake-");
    const paseoHome = join(home, ".paseo");
    const vault = join(home, "vault");
    const repo = join(home, "project-repo");
    const botWs = join(paseoHome, "plugin-data", "personal-assistants", "bots", "primary", "workspace");
    const artifactDir = join(home, ".gemini", "antigravity-cli", "brain", "conv-1");
    const outsideConfig = join(home, "Library", "Surge");
    await mkdir(join(vault, "notes"), { recursive: true });
    await mkdir(join(repo, ".git"), { recursive: true });
    await mkdir(join(botWs, ".claude"), { recursive: true });
    await mkdir(join(botWs, "nested-repo", ".git"), { recursive: true });
    await mkdir(join(artifactDir, "scratch"), { recursive: true });
    await mkdir(outsideConfig, { recursive: true });

    const manager = new ManagerBrakeManager({ homeOverride: home, paseoHome, platform: "darwin" });
    await manager.syncPolicy({
      enabled: true,
      allowedWriteRoots: ["~/vault"],
      maxShellCallsPerTurn: policyOverrides?.maxShellCallsPerTurn ?? 6,
    });
    await manager.onOpenBefore({
      agentId: "mgr-primary",
      provider: "antigravity",
      cwd: botWs,
      purpose: "interactive",
      reason: "resume",
      background: false,
      labels: {},
      metadata: { "personal-assistants.bot-id": "primary" },
    });
    const hook = managerBrakeToolHook(AGY_MANAGER_BRAKE_SENTINEL_DIRNAME);
    const command = hook.hooks[0].command;

    const transcriptPath = join(artifactDir, "transcript.jsonl");
    await writeFile(
      transcriptPath,
      `${JSON.stringify({ step_index: 0, type: "USER_INPUT", created_at: "2026-12-26T00:00:00Z" })}\n`,
    );

    const invoke = (
      toolName: string,
      args: Record<string, unknown>,
      opts?: {
        agentId?: string;
        cwd?: string;
        toolCallId?: string;
        stepIdx?: number;
        lastUserInput?: string;
        transcriptPath?: string;
        artifactDirectoryPath?: string;
      },
    ) => {
      const res = runHook(
        command,
        {
          hookEventName: "PreToolUse",
          conversationId: "conv-1",
          cwd: opts?.cwd ?? botWs,
          artifactDirectoryPath: opts?.artifactDirectoryPath ?? artifactDir,
          transcriptPath: opts?.transcriptPath ?? transcriptPath,
          stepIdx: opts?.stepIdx ?? 1,
          lastUserInput: opts?.lastUserInput ?? "check status",
          toolCall: {
            id: opts?.toolCallId ?? `call-${Math.random().toString(16).slice(2)}`,
            name: toolName,
            args,
          },
        },
        {
          HOME: home,
          PASEO_HOME: paseoHome,
          PASEO_AGENT_ID: opts && "agentId" in opts ? opts.agentId : "mgr-primary",
        },
      );
      expect(res.status).toBe(0);
      expect(res.stderr).toBe("");
      return res.stdout.trim() ? (JSON.parse(res.stdout) as { decision?: string; reason?: string }) : null;
    };

    return { home, paseoHome, vault, repo, botWs, artifactDir, outsideConfig, transcriptPath, manager, command, invoke };
  }

  test("enforces 3-tier write boundary including symlinks, hidden config dirs, and nested git repos", async () => {
    const env = await setupEnv();
    try {
      // Allowed: Vault, artifact scratch, non-Git bot workspace ledger
      for (const tool of ["edit_file", "write_file", "replace_file_content", "write_to_file"]) {
        expect(env.invoke(tool, { Path: join(env.vault, "notes", "decisions.md") })).toBeNull();
        expect(env.invoke(tool, { Path: join(env.artifactDir, "scratch", "queue.md") })).toBeNull();
        expect(env.invoke(tool, { Path: join(env.botWs, "hygiene-queue.md") })).toBeNull();
      }

      // Denied: Git repo, outside config, hidden .claude inside bot workspace, nested .git inside bot workspace
      for (const blockedPath of [
        join(env.repo, "src", "app.ts"),
        join(env.outsideConfig, "proxy.conf"),
        join(env.paseoHome, "config.json"),
        join(env.botWs, ".claude", "settings.json"),
        join(env.botWs, "nested-repo", "README.md"),
      ]) {
        const out = env.invoke("edit_file", { Path: blockedPath });
        expect(out?.decision).toBe("deny");
        expect(out?.reason).toContain("write boundary");
      }

      // Symlink inside Vault pointing outside Vault (both existing and dangling leaf) must be denied
      await symlink(env.outsideConfig, join(env.vault, "escape-link"));
      expect(env.invoke("write_file", { Path: join(env.vault, "escape-link", "proxy.conf") })?.decision).toBe("deny");
      await symlink(join(env.repo, "uncreated-dir"), join(env.vault, "dangling-link"));
      expect(env.invoke("write_file", { Path: join(env.vault, "dangling-link", "index.ts") })?.decision).toBe("deny");

      // Unregistered ordinary task-owner and non-Paseo sessions are strict no-ops (even with fake PATH without node)
      const noNodeEnv = { HOME: env.home, PASEO_HOME: env.paseoHome, PASEO_AGENT_ID: "ordinary-task-owner", PATH: "/usr/bin:/bin" };
      const plainRes = runHook(
        env.command,
        {
          hookEventName: "PreToolUse",
          cwd: env.repo,
          toolCall: { id: "c1", name: "edit_file", args: { Path: join(env.repo, "src", "app.ts") } },
        },
        noNodeEnv,
      );
      expect(plainRes.status).toBe(0);
      expect(plainRes.stdout).toBe("");

      const nonPaseo = runHook(
        env.command,
        {
          hookEventName: "PreToolUse",
          cwd: env.repo,
          toolCall: { id: "c2", name: "edit_file", args: { Path: join(env.repo, "src", "app.ts") } },
        },
        { HOME: env.home, PASEO_HOME: env.paseoHome, PASEO_AGENT_ID: undefined, PATH: "/usr/bin:/bin" },
      );
      expect(nonPaseo.status).toBe(0);
      expect(nonPaseo.stdout).toBe("");
    } finally {
      env.manager.dispose();
    }
  });

  test("allows legitimate Manager commands and denies out-of-bounds local/remote/repo mutations", async () => {
    const env = await setupEnv({ maxShellCallsPerTurn: 0 });
    try {
      const allowedCommands = [
        `cd "${env.vault}" && python3 scripts/sync.py --check && shasum -a 256 notes/decisions.md`,
        `python3 "${env.vault}/scripts/rsi_engine.py" --status`,
        `gh pr view 42 --repo org/repo --json state,mergeCommit && gh run list --repo org/repo --limit 5`,
        `git -C "${env.repo}" status && git -C "${env.repo}" log -n 5 --oneline`,
        `paseo plugin ls | grep smart-router`,
        `paseo plugin update paseo-smart-router --check --json`,
        `paseo usage ls --refresh --json | python3 -c 'import sys,json; print(len(json.load(sys.stdin)))'`,
        `ssh remote-host "export PATH=\\$HOME/.local/bin:\\$PATH; paseo plugin ls | grep smart-router"`,
        `ssh remote-host 'zsh -lc "paseo plugin ls"' | grep smart-router`,
        `ssh remote-host 'scutil --proxy'`,
        `ssh remote-host 'launchctl list'`,
        `bash "${env.vault}/scripts/check.sh"`,
        `ssh -o BatchMode=yes remote-host 'shasum -a 256 /tmp/file && obsidian sync:history path="a.md"'`,
        `ssh remote-host 'paseo workspace archive wks_123 --force 2>&1'`,
        `SCRATCH_DIR="${env.artifactDir}/scratch"\nmkdir -p "$SCRATCH_DIR"\ncat > "$SCRATCH_DIR/report.md" <<'REPORT'\ngit push origin main\nREPORT`,
        `gh pr view 7 | python3 -c "print(1 > 0)"`,
        `ps aux | grep -E "xcodebuild|runner" || true`,
      ];
      for (const CommandLine of allowedCommands) {
        expect({ CommandLine, out: env.invoke("run_command", { CommandLine }) }).toEqual({
          CommandLine,
          out: null,
        });
      }

      const deniedCommands = [
        `ssh remote-host 'set -euo pipefail\nCONF="/etc/proxy.conf"\nmkdir -p /tmp/bak\npython3 - "$CONF" << "PY"\nprint("edit")\nPY'`,
        `ssh remote-host 'sed -i "" "s/a/b/" /etc/proxy.conf'`,
        `ssh remote-host 'echo x > /tmp/remote.conf'`,
        `ssh remote-host 'surge-cli reload'`,
        `ssh remote-host 'zsh -lc "surge-cli reload"'`,
        `scp "${env.vault}/a.md" remote-host:/tmp/a.md`,
        `rsync -av "${env.vault}/" remote-host:/tmp/vault/`,
        `git -C "${env.repo}" add . && git -C "${env.repo}" commit -m "fix"`,
        `git -C "${env.repo}" push origin main`,
        `git -C "${env.repo}" worktree add -b feat /tmp/wt`,
        `git -C "${env.repo}" config user.email test@example.com`,
        `git -C "${env.repo}" restore src/app.ts`,
        `paseo plugin disable paseo-smart-router`,
        `ssh remote-host 'paseo plugin disable paseo-smart-router'`,
        `gh pr create --repo org/repo --fill`,
        `gh pr merge 42 --repo org/repo --squash`,
        `gh run watch 123 --repo org/repo`,
        `gh pr checks 42 --repo org/repo --watch`,
        `gh api -X POST repos/org/repo/issues -f title=hi`,
        `sudo launchctl kickstart -k system/com.apple.screensharing`,
        `defaults write com.example.app Flag -bool true`,
        `tailscale set --advertise-exit-node`,
        `surge-cli reload`,
        `paseo plugin update paseo-smart-router --yes`,
        `paseo plugin install example/pkg`,
        `sed -i '' 's/a/b/' "${env.outsideConfig}/proxy.conf"`,
        `echo test > "${env.outsideConfig}/proxy.conf"`,
        `cat >| "${env.outsideConfig}/proxy.conf"`,
        `sh -c 'git push origin main'`,
        `echo "git push" | bash`,
        `curl -X POST https://example.com/api -d '{"a":1}'`,
      ];
      for (const CommandLine of deniedCommands) {
        const out = env.invoke("run_command", { CommandLine });
        expect({ CommandLine, decision: out?.decision }).toEqual({ CommandLine, decision: "deny" });
        expect(out?.reason).toContain("out-of-bounds command");
      }
    } finally {
      env.manager.dispose();
    }
  }, 10_000);

  test("enforces atomic per-turn shell budget with transcript USER_INPUT turn boundaries, parallel concurrency, and toolCall.id dedup", async () => {
    const env = await setupEnv({ maxShellCallsPerTurn: 3 });
    try {
      // Turn 1 (step_index 0): 3 allowed calls + idempotent retry of call-1 + 4th call denied
      expect(env.invoke("run_command", { CommandLine: "echo 1" }, { toolCallId: "t1-c1", stepIdx: 1 })).toBeNull();
      expect(env.invoke("run_command", { CommandLine: "echo 1-retry" }, { toolCallId: "t1-c1", stepIdx: 1 })).toBeNull();
      expect(env.invoke("run_command", { CommandLine: "echo 2" }, { toolCallId: "t1-c2", stepIdx: 2 })).toBeNull();
      expect(env.invoke("run_command", { CommandLine: "echo 3" }, { toolCallId: "t1-c3", stepIdx: 3 })).toBeNull();

      const fourth = env.invoke("run_command", { CommandLine: "echo 4" }, { toolCallId: "t1-c4", stepIdx: 4 });
      expect(fourth?.decision).toBe("deny");
      expect(fourth?.reason).toContain("turn shell budget");

      // Even after shell budget is reached, Vault writes remain allowed
      expect(env.invoke("edit_file", { Path: join(env.vault, "notes", "decisions.md") })).toBeNull();

      // Turn 2 with IDENTICAL lastUserInput ("继续") resets strictly via transcript USER_INPUT step_index
      await writeFile(
        env.transcriptPath,
        [
          JSON.stringify({ step_index: 0, type: "USER_INPUT", created_at: "2026-12-26T00:00:00Z" }),
          JSON.stringify({ step_index: 10, type: "USER_INPUT", created_at: "2026-12-26T00:01:00Z" }),
        ].join("\n") + "\n",
      );
      expect(
        env.invoke("run_command", { CommandLine: "echo turn2-1" }, { toolCallId: "t2-c1", stepIdx: 11, lastUserInput: "check status" }),
      ).toBeNull();

      // Turn 3: 8 parallel concurrent run_command hooks racing a budget of 3 -> exactly 3 allow, 5 deny
      await writeFile(
        env.transcriptPath,
        [
          JSON.stringify({ step_index: 0, type: "USER_INPUT", created_at: "2026-12-26T00:00:00Z" }),
          JSON.stringify({ step_index: 10, type: "USER_INPUT", created_at: "2026-12-26T00:01:00Z" }),
          JSON.stringify({ step_index: 20, type: "USER_INPUT", created_at: "2026-12-26T00:02:00Z" }),
        ].join("\n") + "\n",
      );
      const parallelResults = await Promise.all(
        Array.from({ length: 8 }, (_, i) =>
          runHookAsync(
            env.command,
            {
              hookEventName: "PreToolUse",
              conversationId: "conv-1",
              cwd: env.botWs,
              artifactDirectoryPath: env.artifactDir,
              transcriptPath: env.transcriptPath,
              stepIdx: 21 + i,
              lastUserInput: "parallel check",
              toolCall: { id: `t3-p${i}`, name: "run_command", args: { CommandLine: `echo ${i}` } },
            },
            { HOME: env.home, PASEO_HOME: env.paseoHome, PASEO_AGENT_ID: "mgr-primary" },
          ),
        ),
      );
      let allowedCount = 0;
      let deniedCount = 0;
      for (const r of parallelResults) {
        expect(r.status).toBe(0);
        if (!r.stdout.trim()) allowedCount += 1;
        else {
          expect(JSON.parse(r.stdout).decision).toBe("deny");
          deniedCount += 1;
        }
      }
      expect(allowedCount).toBe(3);
      expect(deniedCount).toBe(5);
    } finally {
      env.manager.dispose();
    }
  });
});

describe("ManagerBrakeManager — lifecycle, reload isolation, standalone tabs, and server wiring", () => {
  test("reload overlap isolation, pagination degradation safety, history-open no-op, archive watermark, and win32 skip", async () => {
    const home = await makeTempDir("mgr-lifecycle-");
    const paseoHome = join(home, ".paseo");
    const botWs = join(paseoHome, "plugin-data", "personal-assistants", "bots", "primary", "workspace");
    const outside = join(home, "etc", "app.conf");
    await mkdir(botWs, { recursive: true });
    await mkdir(join(home, "etc"), { recursive: true });

    const instA = new ManagerBrakeManager({ homeOverride: home, paseoHome, platform: "darwin" });
    await instA.syncPolicy({ enabled: true, allowedWriteRoots: [], maxShellCallsPerTurn: 6 });
    await instA.onOpenBefore({
      agentId: "mgr-1",
      provider: "antigravity",
      cwd: botWs,
      purpose: "interactive",
      reason: "resume",
      background: false,
      labels: {},
      metadata: { "personal-assistants.bot-id": "primary" },
    });

    // History open must not mutate registration
    await instA.onOpenBefore({
      agentId: "mgr-history-only",
      provider: "antigravity",
      cwd: botWs,
      purpose: "history",
      reason: "resume",
      background: false,
      labels: {},
      metadata: { "personal-assistants.bot-id": "primary" },
    });

    const command = managerBrakeToolHook(AGY_MANAGER_BRAKE_SENTINEL_DIRNAME).hooks[0].command;
    const probe = (agentId: string) =>
      runHook(
        command,
        { hookEventName: "PreToolUse", cwd: botWs, toolCall: { id: "p1", name: "edit_file", args: { Path: outside } } },
        { HOME: home, PASEO_HOME: paseoHome, PASEO_AGENT_ID: agentId },
      );

    expect(JSON.parse(probe("mgr-1").stdout).decision).toBe("deny");
    expect(probe("mgr-history-only").stdout).toBe("");

    // Overlapping reload: Instance B publishes active.enabled BEFORE registering mgr-1 -> mgr-1 stays protected via Instance A!
    await new Promise((r) => setTimeout(r, 5));
    const instB = new ManagerBrakeManager({ homeOverride: home, paseoHome, platform: "darwin" });
    await instB.syncPolicy({ enabled: true, allowedWriteRoots: [], maxShellCallsPerTurn: 4 });
    expect(JSON.parse(probe("mgr-1").stdout).decision).toBe("deny");
    await instB.onOpenBefore({
      agentId: "mgr-1",
      provider: "antigravity",
      cwd: botWs,
      purpose: "interactive",
      reason: "resume",
      background: false,
      labels: {},
      metadata: { "personal-assistants.bot-id": "primary" },
    });
    // Disposing Instance A must NOT break Instance B
    instA.dispose();
    expect(JSON.parse(probe("mgr-1").stdout).decision).toBe("deny");

    // Subsequent opt-out / demotion on tracked agent unregisters it via onAgentHint
    await instB.onAgentHint(
      {
        id: "mgr-1",
        workspaceId: "wks-1",
        parentAgentId: null,
        provider: "antigravity",
        cwd: botWs,
        title: "Primary",
        background: false,
        metadata: { "personal-assistants.bot-id": "primary", "smart-router.disableManagerBrake": true },
      },
      { agents: { ref: () => ({ refresh: async () => null }) } } as unknown as Paseo,
      "turn-2",
    );
    expect(probe("mgr-1").stdout).toBe("");

    // Re-register mgr-1, then verify failed pagination degrades without pruning
    await instB.onOpenBefore({
      agentId: "mgr-1",
      provider: "antigravity",
      cwd: botWs,
      purpose: "interactive",
      reason: "resume",
      background: false,
      labels: {},
      metadata: { "personal-assistants.bot-id": "primary" },
    });
    const brokenPaseo = {
      agents: {
        list: async () => {
          throw new Error("daemon busy");
        },
        ref: () => ({ refresh: async () => null }),
      },
    } as unknown as Paseo;
    expect(await instB.reconcileAll(brokenPaseo)).toBe(false);
    expect(instB.getStatus().state).toBe("degraded");
    expect(JSON.parse(probe("mgr-1").stdout).decision).toBe("deny");

    // Archiving removes registration cleanly
    await instB.onAgentArchived("mgr-1");
    expect(probe("mgr-1").stdout).toBe("");

    instB.dispose();
    expect(probe("mgr-1").stdout).toBe("");

    // Dead-PID stale instance dir is pruned even when a fresh instance starts with brake disabled
    const staleDir = join(
      paseoHome,
      "plugin-data",
      "paseo-smart-router",
      AGY_MANAGER_BRAKE_SENTINEL_DIRNAME,
      "inst-000000000000001-pid-99999999-deadbeef",
    );
    await mkdir(join(staleDir, "agents"), { recursive: true });
    await writeFile(join(staleDir, "policy.json"), JSON.stringify({ allowedWriteRoots: [], maxShellCallsPerTurn: 6 }));
    await writeFile(join(staleDir, "agents", "mgr-dead.json"), JSON.stringify({ cwd: botWs, turnId: null }));
    await writeFile(join(staleDir, "active.enabled"), "stale\n");
    const disabledInst = new ManagerBrakeManager({ homeOverride: home, paseoHome, platform: "darwin" });
    await disabledInst.syncPolicy({ enabled: false, allowedWriteRoots: [], maxShellCallsPerTurn: 6 });
    expect(probe("mgr-dead").stdout).toBe("");
    disabledInst.dispose();

    // Windows skips cleanly
    const winInst = new ManagerBrakeManager({ homeOverride: home, paseoHome, platform: "win32" });
    await winInst.syncPolicy({ enabled: true, allowedWriteRoots: [], maxShellCallsPerTurn: 6 });
    expect(winInst.getStatus().state).toBe("disabled");
    winInst.dispose();
  });

  test("createSmartRouterServer covers pre-existing standing Manager, newly opened standalone tab, scheduled exclusion, and transient invalid settings", async () => {
    const home = await makeTempDir("mgr-server-");
    const paseoHome = join(home, ".paseo");
    const vault = join(home, "vault");
    const botWs = join(paseoHome, "plugin-data", "personal-assistants", "bots", "primary", "workspace");
    const repo = join(home, "repo");
    await mkdir(join(home, ".gemini", "config"), { recursive: true });
    await mkdir(vault, { recursive: true });
    await mkdir(botWs, { recursive: true });
    await mkdir(join(repo, ".git"), { recursive: true });
    await writeFile(join(paseoHome, "config.json"), "{}");

    let settingsListener: ((state: any) => void) | null = null;
    const hooks = new Map<string, Array<(...args: any[]) => unknown>>();
    const initialConfig = parseSmartRouterConfig({
      policy: {
        antigravitySubagentWaitGuard: true,
        antigravityManagerInlineBrake: {
          enabled: true,
          allowedWriteRoots: ["~/vault"],
          maxShellCallsPerTurn: 6,
        },
      },
    });
    const mockServer = {
      registerSettings: () => ({
        read: async () => ({ status: "ready", values: initialConfig }),
        subscribe: (fn: (state: any) => void) => {
          settingsListener = fn;
          return () => {};
        },
      }),
      registerProvider: () => () => {},
      registerUsageSource: () => () => {},
      handle: () => () => {},
      addHook(name: string, fn: (...args: any[]) => unknown) {
        const list = hooks.get(name) ?? [];
        list.push(fn);
        hooks.set(name, list);
        return () => {};
      },
      notifications: { send: async () => ({ status: "sent" }) },
    } as unknown as PluginServerContext;

    let failNextList = true;
    const liveAgents = [
      {
        agent: {
          id: "standing-flow-1",
          title: "Primary Bot",
          provider: "antigravity",
          cwd: botWs,
          workspaceId: "wks-bot",
          parentAgentId: null,
          background: false,
          archivedAt: null,
          status: "idle",
          labels: {},
          metadata: { "personal-assistants.bot-id": "primary" },
        },
      },
      {
        agent: {
          id: "paseo-bot-label-only",
          title: "Label Bot",
          provider: "antigravity",
          cwd: join(home, "other-bot-dir"),
          workspaceId: "wks-pbot",
          parentAgentId: null,
          background: false,
          archivedAt: null,
          status: "idle",
          labels: { "paseo-bots.bot": "ops" },
          metadata: {},
        },
      },
      {
        agent: {
          id: "scheduled-in-bot-ws",
          title: "Scheduled Wake",
          provider: "antigravity",
          cwd: botWs,
          workspaceId: "wks-sched",
          parentAgentId: null,
          background: false,
          archivedAt: null,
          status: "idle",
          labels: { "paseo.schedule-id": "s1", "paseo.schedule-run": "r1" },
          metadata: { "personal-assistants.bot-id": "primary" },
        },
      },
      {
        agent: {
          id: "ordinary-task-1",
          title: "Task Owner",
          provider: "antigravity",
          cwd: repo,
          workspaceId: "wks-task",
          parentAgentId: null,
          background: false,
          archivedAt: null,
          status: "idle",
          labels: { "paseo.parent-agent-id": "standing-flow-1" },
          metadata: {},
        },
      },
    ];

    const mockPaseo = {
      providers: { refresh: async () => {}, snapshot: async () => ({ entries: [] }), list: async () => [] },
      usage: { list: async () => [] },
      agents: {
        list: async () => {
          if (failNextList) {
            failNextList = false;
            throw new Error("transient list failure");
          }
          return { entries: liveAgents, pageInfo: { hasMore: false } };
        },
        ref: (id: string) => ({
          refresh: async () => liveAgents.find((e) => e.agent.id === id) ?? null,
          setMetadata: async () => {},
        }),
      },
      workspaces: { ref: () => ({ refresh: async () => null }) },
    } as unknown as Paseo;

    const previousHome = process.env.PASEO_HOME;
    process.env.PASEO_HOME = paseoHome;
    let cleanup: (() => void) | undefined;
    try {
      cleanup = createSmartRouterServer(mockServer, {
        agyScheduleHookDeps: { homeOverride: home, paseoHome, platform: "darwin" },
        managerBrakeDeps: { homeOverride: home, paseoHome, platform: "darwin" },
      });
      const openBefore = hooks.get("agent.open.before")?.[0]!;
      const hooksPath = join(home, ".gemini", "config", "hooks.json");

      // Trigger bindPaseo via an open.before on a brand-new standalone Flow tab (already persisted in Paseo's agent store at open time)
      liveAgents.push({
        agent: {
          id: "standalone-flow-tab-2",
          title: "Standalone Flow Tab",
          provider: "antigravity",
          cwd: botWs,
          workspaceId: "wks-bot",
          parentAgentId: null,
          background: false,
          archivedAt: null,
          status: "idle",
          labels: {},
          metadata: { "personal-assistants.bot-id": "primary" },
        },
      });
      const newTabOpen = await openBefore(
        {
          request: {
            agentId: "standalone-flow-tab-2",
            workspaceId: "wks-bot",
            provider: "antigravity",
            cwd: botWs,
            purpose: "interactive",
            reason: "create",
            background: false,
            labels: {},
            metadata: { "personal-assistants.bot-id": "primary" },
            capabilities: { appendSystemPrompt: true },
            tools: [{ name: "switch_agent_provider" }, { name: "get_cluster_routing_status" }],
            env: { PRESERVED: "1" },
            appendSystemPrompt: [],
          },
        },
        { paseo: mockPaseo },
      );
      // Must NOT mutate request.env or appendSystemPrompt for standing/tab brake
      expect(newTabOpen).toBeUndefined();

      // First reconcileAll failed transiently; next agent.turn.before must retry and register both standing-flow-1 and paseo-bot-label-only
      const turnBefore = hooks.get("agent.turn.before")?.[0]!;
      await new Promise((r) => setTimeout(r, 30));
      await turnBefore(
        {
          agent: {
            id: "ordinary-task-1",
            workspaceId: "wks-task",
            parentAgentId: "standing-flow-1",
            provider: "antigravity",
            cwd: repo,
            title: "Task Owner",
            background: false,
            metadata: {},
          },
          turnId: "turn-retry",
        },
        { paseo: mockPaseo },
      );

      await eventually(async () => {
        const doc = JSON.parse(await readFile(hooksPath, "utf8")) as Record<string, any>;
        expect(doc[AGY_SCHEDULE_HOOK_KEY]).toBeDefined();
        const groups = doc[AGY_MANAGER_BRAKE_HOOK_KEY]?.PreToolUse ?? [];
        const brakeGroup = groups.find((g: any) => typeof g.matcher === "string" && g.matcher.includes("replace_file_content"));
        expect(brakeGroup).toBeDefined();
        const cmd = brakeGroup.hooks[0].command as string;

        const testEdit = (agentId: string, targetPath: string) =>
          runHook(
            cmd,
            { hookEventName: "PreToolUse", cwd: botWs, toolCall: { id: "e1", name: "edit_file", args: { Path: targetPath } } },
            { HOME: home, PASEO_HOME: paseoHome, PASEO_AGENT_ID: agentId },
          );

        // Pre-existing standing Manager, label-only paseo-bots resident (recovered after retry), AND newly opened standalone tab are braked
        expect(JSON.parse(testEdit("standing-flow-1", join(repo, "x.ts")).stdout).decision).toBe("deny");
        expect(JSON.parse(testEdit("paseo-bot-label-only", join(repo, "x.ts")).stdout).decision).toBe("deny");
        expect(JSON.parse(testEdit("standalone-flow-tab-2", join(repo, "x.ts")).stdout).decision).toBe("deny");
        // Vault write allowed for both
        expect(testEdit("standing-flow-1", join(vault, "note.md")).stdout).toBe("");
        expect(testEdit("standalone-flow-tab-2", join(vault, "note.md")).stdout).toBe("");
        // Scheduled run & ordinary task-owner are unaffected
        expect(testEdit("scheduled-in-bot-ws", join(repo, "x.ts")).stdout).toBe("");
        expect(testEdit("ordinary-task-1", join(repo, "x.ts")).stdout).toBe("");
      });

      // Transient loading/invalid settings must NOT tear down active brake enforcement
      settingsListener?.({ status: "loading" });
      await new Promise((r) => setTimeout(r, 30));
      const docAfterTransient = JSON.parse(await readFile(hooksPath, "utf8")) as Record<string, any>;
      const brakeCmd = docAfterTransient[AGY_MANAGER_BRAKE_HOOK_KEY].PreToolUse[0].hooks[0].command;
      expect(
        JSON.parse(
          runHook(
            brakeCmd,
            { hookEventName: "PreToolUse", cwd: botWs, toolCall: { id: "e2", name: "edit_file", args: { Path: join(repo, "x.ts") } } },
            { HOME: home, PASEO_HOME: paseoHome, PASEO_AGENT_ID: "standing-flow-1" },
          ).stdout,
        ).decision,
      ).toBe("deny");

      // Explicit OFF tears down enforcement immediately
      settingsListener?.({
        status: "ready",
        values: parseSmartRouterConfig({
          policy: {
            antigravitySubagentWaitGuard: true,
            antigravityManagerInlineBrake: { enabled: false, allowedWriteRoots: [], maxShellCallsPerTurn: 6 },
          },
        }),
      });
      await eventually(() => {
        const res = runHook(
          brakeCmd,
          { hookEventName: "PreToolUse", cwd: botWs, toolCall: { id: "e3", name: "edit_file", args: { Path: join(repo, "x.ts") } } },
          { HOME: home, PASEO_HOME: paseoHome, PASEO_AGENT_ID: "standing-flow-1" },
        );
        expect(res.stdout).toBe("");
      });
    } finally {
      cleanup?.();
      if (previousHome === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = previousHome;
    }
  });
});
