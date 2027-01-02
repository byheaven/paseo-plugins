import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_SMART_ROUTER_CONFIG,
  diagnoseNoCreditsBurnBlock,
  isBlockedByNoCreditsBurn,
  type ProviderControlConfig,
} from "../shared/settings";
import { formatStrictReadinessDenial } from "../shared/auto-resume";
import { AGY_SCHEDULE_HOOK_REASON } from "./agy-schedule-hook";
import { isReadOnlyDispatch, isReviewDispatch, shouldAutoProtectChildBilling } from "./dispatch-guard";
import { computePaseoMcpNormalizeAction } from "./agy-mcp-normalize-hook";
import {
  AGY_MANAGER_BRAKE_SENTINEL_DIRNAME,
  ManagerBrakeManager,
  managerBrakeToolHook,
} from "./manager-brake";
import { handleAgentCreateBefore, verifyStrictSlotAdmissionSync } from "./route-hook";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe("actionable refusal diagnostics (refusal carries what passes)", () => {
  test("diagnoseNoCreditsBurnBlock names the exact single cause, matches isBlockedByNoCreditsBurn, and never leaks account keys", () => {
    const nowMs = Date.parse("2026-12-31T12:00:00Z");
    const validControl: ProviderControlConfig = {
      paused: false,
      allowCreditsBurn: true,
      creditsKind: "expiring_free",
      creditsExpiresAt: "2027-01-10T00:00:00Z",
      creditsAccountKey: "acct:secret-user-key",
    };

    const cases: Array<{
      label: string;
      control: ProviderControlConfig | null;
      ctx: Parameters<typeof isBlockedByNoCreditsBurn>[1];
      blocked: boolean;
      expectMatch?: RegExp;
    }> = [
      {
        label: "pure subscription without extra credits passes",
        control: { paused: false, allowCreditsBurn: false },
        ctx: { nowMs, providerId: "codex", hasCreditsBalance: false },
        blocked: false,
      },
      {
        label: "valid fresh expiring_free passes",
        control: validControl,
        ctx: {
          nowMs,
          providerId: "codex",
          accountKey: "acct:secret-user-key",
          creditsFresh: true,
        },
        blocked: false,
      },
      {
        label: "revoked authorization names revocation",
        control: validControl,
        ctx: {
          nowMs,
          providerId: "codex",
          accountKey: "acct:secret-user-key",
          revokedProviders: new Set(["codex"]),
          creditsFresh: true,
        },
        blocked: true,
        expectMatch: /撤销/,
      },
      {
        label: "paid credits names paid",
        control: { ...validControl, creditsKind: "paid" },
        ctx: { nowMs, providerId: "codex", accountKey: "acct:secret-user-key", creditsFresh: true },
        blocked: true,
        expectMatch: /paid|自费/,
      },
      {
        label: "expired authorization names expiration timestamp",
        control: { ...validControl, creditsExpiresAt: "2026-12-30T00:00:00Z" },
        ctx: { nowMs, providerId: "codex", accountKey: "acct:secret-user-key", creditsFresh: true },
        blocked: true,
        expectMatch: /过期.*2026-12-30T00:00:00Z/,
      },
      {
        label: "account mismatch names mismatch without echoing raw account keys",
        control: validControl,
        ctx: { nowMs, providerId: "codex", accountKey: "acct:other-secret", creditsFresh: true },
        blocked: true,
        expectMatch: /身份.*不匹配/,
      },
      {
        label: "stale credits reading names 60s freshness",
        control: validControl,
        ctx: { nowMs, providerId: "codex", accountKey: "acct:secret-user-key", creditsFresh: false },
        blocked: true,
        expectMatch: /60s|新鲜度/,
      },
      {
        label: "unconfigured positive credits balance names unconfigured credits",
        control: { paused: false, allowCreditsBurn: false },
        ctx: { nowMs, providerId: "codex", hasCreditsBalance: true },
        blocked: true,
        expectMatch: /extra credits|allowCreditsBurn/,
      },
    ];

    for (const item of cases) {
      const reason = diagnoseNoCreditsBurnBlock(item.control, item.ctx);
      expect(isBlockedByNoCreditsBurn(item.control, item.ctx)).toBe(item.blocked);
      expect(reason !== null).toBe(item.blocked);
      if (item.blocked) {
        expect(reason!).toMatch(item.expectMatch!);
        expect(reason!).not.toContain("acct:secret-user-key");
        expect(reason!).not.toContain("acct:other-secret");
      }
    }
  });

  test("formatStrictReadinessDenial surfaces all blocking windows safely without leaking labels and distinguishes launch vs switch", () => {
    const exhausted = formatStrictReadinessDenial(
      "codex",
      {
        status: "exhausted",
        windowId: "weekly",
        windowLabel: "acct:CANARY weekly",
        windowKind: "weekly",
        resetsAtMs: Date.parse("2027-01-02T00:00:00Z"),
        blockingWindows: [
          {
            id: "weekly",
            label: "acct:CANARY weekly",
            kind: "weekly",
            resetsAtMs: Date.parse("2027-01-02T00:00:00Z"),
          },
          {
            id: "5h",
            label: "acct:CANARY 5h",
            kind: "session",
            resetsAtMs: Date.parse("2027-01-01T05:00:00Z"),
          },
        ],
      },
      { verb: "拒绝启动", mode: "launch", weeklyCutoffPct: 95, sessionCutoffPct: 95 },
    );
    expect(exhausted).toContain("未通过严格配额准入核验（exhausted");
    expect(exhausted).toContain("周额度窗（阈值 95%）");
    expect(exhausted).toContain("5h 短窗（阈值 95%）");
    expect(exhausted).toContain("2027-01-02T00:00:00.000Z");
    expect(exhausted).toContain("smart-router/");
    expect(exhausted).not.toContain("acct:CANARY");

    const switchDenied = formatStrictReadinessDenial(
      "codex",
      {
        status: "unverifiable",
        detail: "snapshot missing report",
      },
      { verb: "拒绝切换", mode: "switch" },
    );
    expect(switchDenied).toContain("unverifiable");
    expect(switchDenied).toContain("snapshot missing report");
    expect(switchDenied).toContain("勿向 switch_agent_provider 传虚拟路由");
    expect(switchDenied).not.toContain("smart-router/feature");
  });

  test("unknown virtual route error lists configured route IDs so caller passes on next call", async () => {
    const config = {
      ...DEFAULT_SMART_ROUTER_CONFIG,
      routes: [
        {
          id: "feature",
          name: "Feature",
          candidates: [{ provider: "antigravity", model: "gemini-4-neon", tier: "primary" as const, enabled: true }],
        },
        {
          id: "bug",
          name: "Bug",
          candidates: [{ provider: "codex", model: "gpt-6.3-astra", tier: "primary" as const, enabled: true }],
        },
        {
          id: "disabled-only",
          name: "Disabled",
          candidates: [{ provider: "codex", model: "gpt-6.3-astra", tier: "primary" as const, enabled: false }],
        },
      ],
    };

    const minimalUsageCache = {
      getHostProviders: async () => ({ providers: new Set<string>(), catalog: [], providerMeta: [] }),
      peekHostProviders: () => null,
      getUsageSnapshot: async () => ({ reports: [], fetchedAtMs: Date.now(), isExpired: false }),
      peekUsageSnapshot: () => ({ reports: [], fetchedAtMs: Date.now(), isExpired: false }),
      getKnownProtectedProviders: async () => new Set<string>(),
      peekKnownProtectedProviders: () => new Set<string>(),
      getKnownCreditsProviders: async () => new Set<string>(),
      peekKnownCreditsProviders: () => new Set<string>(),
      getStableAccountKey: () => null,
      peekRevokedCreditsBurnProviders: () => new Set<string>(),
      hasConfirmedReboundAfter: () => false,
    };

    let routeErr = "";
    try {
      await handleAgentCreateBefore(
        {
          request: {
            config: { provider: "smart-router", model: "nonexistent-route", title: "Test" },
            labels: {},
            metadata: {},
            tools: [],
            reason: "create",
            purpose: "interactive",
          },
        } as unknown as Parameters<typeof handleAgentCreateBefore>[0],
        {
          paseo: {} as Parameters<typeof handleAgentCreateBefore>[1]["paseo"],
          getConfig: () => config,
          usageCache: minimalUsageCache as unknown as Parameters<typeof handleAgentCreateBefore>[1]["usageCache"],
          decisionLog: { append: async () => {} } as unknown as Parameters<typeof handleAgentCreateBefore>[1]["decisionLog"],
        },
      );
    } catch (err) {
      routeErr = err instanceof Error ? err.message : String(err);
    }
    expect(routeErr).toContain("nonexistent-route");
    expect(routeErr).toContain('"smart-router/feature"');
    expect(routeErr).toContain('"smart-router/bug"');
    expect(routeErr).not.toContain("disabled-only");

    // Verify verifyStrictSlotAdmissionSync reports exact single cause instead of vague 5-way parenthetical
    const nowMs = Date.parse("2026-12-31T12:00:00Z");
    const strictCache = {
      peekProviderMeta: () => [{ id: "codex", family: "codex", enabled: true, authStatus: "authenticated" }],
      peekProviderMetaUnavailable: () => false,
      peekUsageSnapshot: () => ({
        reports: [
          {
            sourceId: "codex",
            provider: "codex",
            status: "available",
            planType: "pro",
            observedAt: new Date(nowMs - 5_000).toISOString(),
            balances: [{ id: "credits", label: "Credits", remaining: 25, unit: "USD" }],
            windows: [{ id: "weekly", label: "Weekly", usedPct: 10, remainingPct: 90 }],
          },
        ],
        fetchedAtMs: nowMs - 5_000,
        isExpired: false,
      }),
      peekKnownProtectedProviders: () => new Set<string>(),
      peekKnownCreditsProviders: () => new Set(["codex"]),
      getStableAccountKey: () => "acct:live-secret",
      peekRevokedCreditsBurnProviders: () => new Set<string>(),
      hasConfirmedReboundAfter: () => false,
    };
    const expiredResult = verifyStrictSlotAdmissionSync({
      provider: "codex",
      model: "gpt-6.3-astra",
      config: {
        ...DEFAULT_SMART_ROUTER_CONFIG,
        providerControls: {
          codex: {
            paused: false,
            allowCreditsBurn: true,
            creditsKind: "expiring_free",
            creditsExpiresAt: "2026-12-30T00:00:00Z",
            creditsAccountKey: "acct:live-secret",
          },
        },
      },
      settingsUsable: true,
      usageCache: strictCache as unknown as Parameters<typeof verifyStrictSlotAdmissionSync>[0]["usageCache"],
      nowMs,
    });
    expect(expiredResult.admitted).toBe(false);
    expect(expiredResult.reason).toContain("已过期");
    expect(expiredResult.reason).toContain("smart-router/");
    expect(expiredResult.reason).not.toContain("未授权、自费、已撤销、身份不匹配或余额读数已过期");
    expect(expiredResult.reason).not.toContain("acct:live-secret");
  });

  test("dispatch guard auto-protects attached children (3-state policy) and agy hooks specify exact passing invocation shape", () => {
    const child = { labels: { "paseo.parent-agent-id": "parent-1" }, metadata: {} };
    // Default (`undefined`): controlled child auto-protected, bare empty shell not.
    expect(shouldAutoProtectChildBilling(child, "Review diff", "Inspect changes")).toBe(true);
    expect(shouldAutoProtectChildBilling(child, null, "")).toBe(false);
    // `true`: even bare empty child shell auto-protected.
    expect(shouldAutoProtectChildBilling(child, null, "", true)).toBe(true);
    // `false`: non-review controlled child exempted, reviews and marked intent remain protected.
    expect(shouldAutoProtectChildBilling(child, "Worker", "Implement feature", false)).toBe(false);
    expect(shouldAutoProtectChildBilling(child, "Red-team review", "Inspect diff", false)).toBe(true);
    // Detached sessions stay outside automatic child protection.
    expect(shouldAutoProtectChildBilling({ ...child, detached: true }, "Worker", "Run task", true)).toBe(false);
    // Quoted MCP dispatch labels keep child billing protection active while empty quoted values do not trigger it.
    expect(
      shouldAutoProtectChildBilling(
        {
          labels: { '"paseo.parent-agent-id"': '"parent-1"', '"paseo.parent-server-id"': '"srv-1"' },
          metadata: {},
        },
        null,
        "",
      ),
    ).toBe(true);
    expect(
      shouldAutoProtectChildBilling(
        {
          labels: { '"paseo.parent-agent-id"': '""', '"paseo.parent-server-id"': '"srv-1"' },
          metadata: {},
        },
        "Worker",
        "Run task",
      ),
    ).toBe(false);

    expect(AGY_SCHEDULE_HOOK_REASON).toContain("[SR:AGY_SCHEDULE_BAN]");
    expect(AGY_SCHEDULE_HOOK_REASON).toContain("call_mcp_tool");
    expect(AGY_SCHEDULE_HOOK_REASON).toContain("create_heartbeat");
    expect(AGY_SCHEDULE_HOOK_REASON).toContain("subscribe_change_request");

    // Unknown remote workspace path emits structured [SR:REMOTE_WORKSPACE_PATH] with passing correction.
    const remoteDeny = computePaseoMcpNormalizeAction(
      {
        ServerName: "paseo",
        ToolName: "create_workspace",
        Arguments: { serverId: "srv_m6", isolation: "worktree", projectId: "proj_unknown" },
      },
      { readClusterProjectsCache: () => ({ selfServerId: "srv_m4", hosts: {} }) },
    );
    expect(remoteDeny.kind).toBe("deny");
    if (remoteDeny.kind === "deny") {
      expect(remoteDeny.payload.reason).toContain("[SR:REMOTE_WORKSPACE_PATH]");
      expect(remoteDeny.payload.reason).toContain("path");
      expect(remoteDeny.payload.reason).toContain("list_workspaces");
    }
  });

  test("F2 additive workflow.access / workflow.role guards never relax read-only or billing protections and emit [SR:*] refusal codes", () => {
    // Additive label signals enforce read-only & review even on neutral prose (including quoted MCP tokens).
    expect(isReadOnlyDispatch("Task", "Inspect the repo", { "workflow.access": "ro" })).toBe(true);
    expect(isReadOnlyDispatch("Task", "Inspect the repo", { '"workflow.access"': '"ro"' })).toBe(true);
    expect(isReadOnlyDispatch("Task", "Inspect the repo", { "workflow.role": "verifier" })).toBe(true);
    expect(isReviewDispatch("Task", "Inspect the repo", { "workflow.role": "reviewer" })).toBe(true);

    // Hazard: workflow.access=rw NEVER relaxes read-only text detection.
    expect(isReadOnlyDispatch("Audit", "Read-only review of diff", { "workflow.access": "rw" })).toBe(true);
    // Availability: workflow.access=rw + neutral write prompt stays writable.
    expect(isReadOnlyDispatch("Feature", "Implement pagination", { "workflow.access": "rw", "workflow.role": "worker" })).toBe(false);

    // Hazard: workflow.role NEVER waives child billing protection and tightens bare reviewer shells.
    expect(
      shouldAutoProtectChildBilling(
        {
          labels: { "paseo.parent-agent-id": "parent-1", "workflow.role": "worker" },
          metadata: {},
        },
        "Worker",
        "Implement feature",
      ),
    ).toBe(true);
    expect(
      shouldAutoProtectChildBilling(
        {
          labels: { "paseo.parent-agent-id": "parent-1", "workflow.role": "reviewer" },
          metadata: {},
        },
        null,
        "",
        false,
      ),
    ).toBe(true);

    // Strict readiness denials emit [SR:STRICT_BILLING_GUARD].
    const denial = formatStrictReadinessDenial(
      "codex",
      { status: "unverifiable", detail: "missing usage report" },
      { verb: "拒绝启动", mode: "launch" },
    );
    expect(denial).toContain("[SR:STRICT_BILLING_GUARD]");
  });

  test("manager brake write/command/budget denials include allowed roots, remaining budget, and exact handoff shape alongside positive passes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "paseo-brake-act-"));
    tempDirs.push(dir);
    const paseoHome = join(dir, ".paseo");
    const allowedVault = join(dir, "allowed-vault");
    const deniedCode = join(dir, "code-repo");
    const botWs = join(paseoHome, "plugin-data", "personal-assistants", "bots", "primary", "workspace");
    const artifactDir = join(dir, ".gemini", "antigravity-cli", "brain", "conv-act");
    await mkdir(allowedVault, { recursive: true });
    await mkdir(join(deniedCode, ".git"), { recursive: true });
    await mkdir(botWs, { recursive: true });
    await mkdir(artifactDir, { recursive: true });

    const transcriptPath = join(artifactDir, "transcript.jsonl");
    await writeFile(
      transcriptPath,
      `${JSON.stringify({ step_index: 0, type: "USER_INPUT", created_at: "2026-12-31T00:00:00Z" })}\n`,
    );

    const manager = new ManagerBrakeManager({ homeOverride: dir, paseoHome, platform: "darwin" });
    try {
      await manager.syncPolicy({
        enabled: true,
        allowedWriteRoots: ["~/allowed-vault"],
        maxShellCallsPerTurn: 1,
      });
      await manager.onOpenBefore({
        agentId: "mgr-1",
        provider: "antigravity",
        cwd: botWs,
        purpose: "interactive",
        reason: "resume",
        background: false,
        labels: {},
        metadata: { "personal-assistants.bot-id": "primary" },
      });

      const cmd = managerBrakeToolHook(AGY_MANAGER_BRAKE_SENTINEL_DIRNAME).hooks[0].command;
      const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: dir, PASEO_HOME: paseoHome, PASEO_AGENT_ID: "mgr-1" };
      const invoke = (toolCall: Record<string, unknown>) =>
        spawnSync("/bin/sh", ["-c", cmd], {
          input: JSON.stringify({
            hookEventName: "PreToolUse",
            conversationId: "conv-act",
            cwd: botWs,
            artifactDirectoryPath: artifactDir,
            transcriptPath,
            stepIdx: 1,
            lastUserInput: "check status",
            toolCall,
          }),
          env,
          encoding: "utf8",
          timeout: 5_000,
        });

      // 1. Write outside allowed root -> denies with actual allowed root & handoff labels
      const badWrite = invoke({ id: "w1", name: "edit_file", args: { Path: join(deniedCode, "a.ts") } });
      expect(badWrite.status).toBe(0);
      const badWriteJson = JSON.parse(badWrite.stdout);
      expect(badWriteJson.decision).toBe("deny");
      expect(badWriteJson.reason).toContain("allowed-vault");
      expect(badWriteJson.reason).toContain("smart-router.no-credits-burn");

      // Paired positive write inside allowed root passes (empty stdout)
      const okWrite = invoke({ id: "w2", name: "edit_file", args: { Path: join(allowedVault, "note.md") } });
      expect(okWrite.status).toBe(0);
      expect(okWrite.stdout.trim()).toBe("");

      // 2. Out-of-bounds mutation command -> denies with exact handoff call shape
      const badCmd = invoke({ id: "c1", name: "run_command", args: { CommandLine: "git merge origin/main" } });
      expect(badCmd.status).toBe(0);
      const badCmdJson = JSON.parse(badCmd.stdout);
      expect(badCmdJson.decision).toBe("deny");
      expect(badCmdJson.reason).toContain("smart-router.no-credits-burn");
      expect(badCmdJson.reason).toContain("workspaceId");
      expect(badCmdJson.reason).toContain("title");
      expect(badCmdJson.reason).toContain("initialPrompt");
      expect(badCmdJson.reason).toContain("detached: true");

      // 3. Within-budget read-only command passes, then next command hits budget with 0/1 remaining warning
      const okCmd = invoke({ id: "c2", name: "run_command", args: { CommandLine: "ls -la" } });
      expect(okCmd.status).toBe(0);
      expect(okCmd.stdout.trim()).toBe("");

      const overBudget = invoke({ id: "c3", name: "run_command", args: { CommandLine: "pwd" } });
      expect(overBudget.status).toBe(0);
      const overBudgetJson = JSON.parse(overBudget.stdout);
      expect(overBudgetJson.decision).toBe("deny");
      expect(overBudgetJson.reason).toContain("0/1");
      expect(overBudgetJson.reason).toContain("smart-router.no-credits-burn");
    } finally {
      await manager.dispose();
    }
  });
});
