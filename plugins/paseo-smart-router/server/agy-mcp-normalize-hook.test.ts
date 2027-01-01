import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AGY_MCP_NORMALIZE_HOOK_ENTRY,
  AGY_MCP_NORMALIZE_HOOK_KEY,
  AGY_MCP_NORMALIZE_SENTINEL_DIRNAME,
  computePaseoMcpNormalizeAction,
} from "./agy-mcp-normalize-hook";
import { AGY_SCHEDULE_HOOK_KEY, AgyScheduleHookManager } from "./agy-schedule-hook";

function runHookShell(
  stdinObj: unknown,
  env: Record<string, string>,
): string {
  const command = AGY_MCP_NORMALIZE_HOOK_ENTRY.PreToolUse[0].hooks[0].command;
  return execFileSync("/bin/sh", ["-c", command], {
    input: JSON.stringify(stdinObj),
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", ...env },
    encoding: "utf8",
    timeout: 5_000,
  });
}

describe("Antigravity PreToolUse 1-shot MCP normalizer (M1/M2/H5)", () => {
  test("executes real PreToolUse command for 1-shot create_agent overwrite, preserves nested fields, is idempotent, and never guesses billing", async () => {
    const home = await mkdtemp(join(tmpdir(), "sr-mcp-norm-"));
    try {
      const paseoHome = join(home, ".paseo");
      const mgr = new AgyScheduleHookManager({ homeOverride: home, paseoHome, platform: "darwin" });
      await mgr.sync({ enabled: true, forceIncludeDefault: true });

      const env = { HOME: home, PASEO_HOME: paseoHome, PASEO_AGENT_ID: "agent-test-1" };
      const dirtyArgs = {
        workspaceId: "wks_1",
        provider: "codex/gpt-6",
        prompt: "Audit the parser",
        modeId: "auto",
        thinkingOptionId: "high",
        title: "A very long dispatch title that clearly exceeds sixty characters in total length",
        background: null,
        settings: {
          features: null,
          systemPrompt: "Keep strict scope",
        },
        labels: {
          '"smart-router.no-credits-burn"': '"true"',
          "workflow.role": "reviewer",
        },
      };

      const stdout = runHookShell(
        {
          toolCall: {
            name: "call_mcp_tool",
            args: { ServerName: "paseo", ToolName: "create_agent", Arguments: dirtyArgs },
          },
        },
        env,
      );
      const parsed = JSON.parse(stdout);
      const outArgs = parsed.overwrite.Arguments;
      expect(outArgs.workspaceId).toBe("wks_1");
      expect(outArgs.provider).toBe("codex/gpt-6");
      expect(outArgs.initialPrompt).toBe("Audit the parser");
      expect("prompt" in outArgs).toBe(false);
      expect("background" in outArgs).toBe(false);
      expect(outArgs.settings).toEqual({
        systemPrompt: "Keep strict scope",
        modeId: "auto",
        thinkingOptionId: "high",
      });
      expect(outArgs.title.length).toBeLessThanOrEqual(60);
      expect(outArgs.labels).toEqual({
        "smart-router.no-credits-burn": "true",
        "workflow.role": "reviewer",
      });

      // Idempotency: piping the normalized Arguments back through produces empty stdout (no-op).
      const secondPass = runHookShell(
        {
          toolCall: {
            name: "call_mcp_tool",
            args: { ServerName: "paseo", ToolName: "create_agent", Arguments: outArgs },
          },
        },
        env,
      );
      expect(secondPass).toBe("");

      // Preserves non-null settings.features and NEVER guesses/flips billing labels.
      const keepValid = computePaseoMcpNormalizeAction({
        ServerName: "paseo",
        ToolName: "create_agent",
        Arguments: {
          workspaceId: "wks_1",
          settings: { features: { fast_mode: true } },
          labels: { smart_router_no_credits_burn: "false" },
        },
      });
      expect(keepValid.kind).toBe("noop");

      // Non-Paseo AGY session (PASEO_AGENT_ID unset) exits cleanly with empty stdout.
      const noAgentStdout = runHookShell(
        {
          toolCall: {
            name: "call_mcp_tool",
            args: { ServerName: "paseo", ToolName: "create_agent", Arguments: dirtyArgs },
          },
        },
        { HOME: home, PASEO_HOME: paseoHome },
      );
      expect(noAgentStdout).toBe("");

      // Dispose removes ONLY this instance's sentinel, turning hook into no-op.
      mgr.dispose();
      const postDispose = runHookShell(
        {
          toolCall: {
            name: "call_mcp_tool",
            args: { ServerName: "paseo", ToolName: "create_agent", Arguments: dirtyArgs },
          },
        },
        env,
      );
      expect(postDispose).toBe("");
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test("create_workspace injects path 1-shot strictly for remote serverId, denies unknown remote project, and leaves same-host native resolution untouched (H5)", async () => {
    const home = await mkdtemp(join(tmpdir(), "sr-mcp-ws-"));
    try {
      const paseoHome = join(home, ".paseo");
      const dataDir = join(paseoHome, "plugin-data", "paseo-smart-router");
      await mkdir(join(dataDir, AGY_MCP_NORMALIZE_SENTINEL_DIRNAME), { recursive: true });
      await writeFile(join(dataDir, AGY_MCP_NORMALIZE_SENTINEL_DIRNAME, "pid-1-test.enabled"), "ok\n");
      await writeFile(
        join(dataDir, "cluster-projects.json"),
        JSON.stringify({
          version: 1,
          selfServerId: "srv_host_a",
          updatedAt: new Date().toISOString(),
          ttlMs: 24 * 3_600_000,
          hosts: {
            srv_host_a: { sampledAt: new Date().toISOString(), projects: { proj_local: "/opt/projects/vault" } },
            srv_host_b: { sampledAt: new Date().toISOString(), projects: { proj_alpha: "/opt/projects/alpha" } },
          },
        }),
        "utf8",
      );
      const env = { HOME: home, PASEO_HOME: paseoHome, PASEO_AGENT_ID: "agent-ws-1" };

      // 1) Remote known project -> 1-shot overwrite injects path & strips null mode/prNumber (0 retries).
      const remoteKnown = JSON.parse(
        runHookShell(
          {
            toolCall: {
              name: "call_mcp_tool",
              args: {
                ServerName: "paseo",
                ToolName: "create_workspace",
                Arguments: {
                  serverId: "srv_host_b",
                  isolation: "worktree",
                  projectId: "proj_alpha",
                  mode: null,
                  prNumber: null,
                },
              },
            },
          },
          env,
        ),
      );
      expect(remoteKnown.overwrite.Arguments).toEqual({
        serverId: "srv_host_b",
        isolation: "worktree",
        projectId: "proj_alpha",
        path: "/opt/projects/alpha",
      });

      // 2) Remote unknown project -> actionable [SR:REMOTE_WORKSPACE_PATH] deny.
      const remoteUnknown = JSON.parse(
        runHookShell(
          {
            toolCall: {
              name: "call_mcp_tool",
              args: {
                ServerName: "paseo",
                ToolName: "create_workspace",
                Arguments: {
                  serverId: "srv_host_b",
                  isolation: "local",
                  projectId: "proj_new_unindexed",
                },
              },
            },
          },
          env,
        ),
      );
      expect(remoteUnknown.decision).toBe("deny");
      expect(remoteUnknown.reason).toContain("[SR:REMOTE_WORKSPACE_PATH]");

      // 3) Same-host serverId === selfServerId -> untouched (no-op, Paseo native projectId resolution stays authoritative).
      const sameHost = runHookShell(
        {
          toolCall: {
            name: "call_mcp_tool",
            args: {
              ServerName: "paseo",
              ToolName: "create_workspace",
              Arguments: {
                serverId: "srv_host_a",
                isolation: "worktree",
                projectId: "proj_local",
              },
            },
          },
        },
        env,
      );
      expect(sameHost).toBe("");
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test("concurrent hooks.json sync, older-daemon coexistence, and independent sentinel cleanup stay intact (M2)", async () => {
    const home = await mkdtemp(join(tmpdir(), "sr-mcp-coexist-"));
    try {
      const paseoA = join(home, ".paseo-a");
      const paseoB = join(home, ".paseo-b");
      const mgrA = new AgyScheduleHookManager({ homeOverride: home, paseoHome: paseoA, platform: "darwin" });
      const mgrB = new AgyScheduleHookManager({ homeOverride: home, paseoHome: paseoB, platform: "darwin" });

      // Concurrent writes to shared ~/.gemini/config/hooks.json succeed cleanly.
      const [resA, resB] = await Promise.all([
        mgrA.sync({ enabled: true, forceIncludeDefault: true }),
        mgrB.sync({ enabled: true, forceIncludeDefault: true }),
      ]);
      expect(resA.errors).toEqual([]);
      expect(resB.errors).toEqual([]);

      const hooksPath = join(home, ".gemini", "config", "hooks.json");
      const doc = JSON.parse(await readFile(hooksPath, "utf8"));
      expect(doc[AGY_SCHEDULE_HOOK_KEY]).toBeDefined();
      expect(doc[AGY_MCP_NORMALIZE_HOOK_KEY]).toBeDefined();

      // Simulate an older daemon rewriting only `paseo-smart-router-ban-schedule` in shared hooks.json.
      doc[AGY_SCHEDULE_HOOK_KEY] = { PreToolUse: [] };
      await writeFile(hooksPath, JSON.stringify(doc, null, 2), "utf8");
      const afterOlderDaemon = JSON.parse(await readFile(hooksPath, "utf8"));
      expect(afterOlderDaemon[AGY_MCP_NORMALIZE_HOOK_KEY]).toEqual(AGY_MCP_NORMALIZE_HOOK_ENTRY);

      // Disposing mgrA removes only mgrA's sentinel, leaving mgrB active and hooks.json valid.
      mgrA.dispose();
      const envB = { HOME: home, PASEO_HOME: paseoB, PASEO_AGENT_ID: "agent-b" };
      const outB = runHookShell(
        {
          toolCall: {
            name: "call_mcp_tool",
            args: { ServerName: "paseo", ToolName: "create_agent", Arguments: { settings: { features: null } } },
          },
        },
        envB,
      );
      expect(JSON.parse(outB).overwrite.Arguments).toEqual({ settings: {} });
      mgrB.dispose();
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});
