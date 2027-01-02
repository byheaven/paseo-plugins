import { writableCaller } from "../tests/switch-caller";
import { describe, expect, jest, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  NATIVE_MODE_GUARD_OPT_OUT_LABEL_KEY,
  NATIVE_MODE_GUARD_OPT_OUT_METADATA_KEY,
} from "../shared/agent-helpers";
import {
  inferCanonicalModeIntent,
  resolveDirectNativeMode,
  resolveNativeModeForProvider,
  resolveProviderSwitchMode,
  resolveSafeFailoverMode,
  resolveUnattendedMode,
} from "../shared/mode-mapping";
import { NATIVE_MODE_GUARD_METADATA_KEY } from "../shared/route-metadata";
import { parseSmartRouterConfig } from "../shared/settings";
import { createSmartRouterServer } from "../index.server";
import { DecisionLogStore } from "./decision-log";
import { NativeModeGuardCoordinator } from "./native-mode-guard";
import { prepareAgentModeChange, setAgentModeInPlace } from "./provider-switch";
import { handleAgentCreateBefore } from "./route-hook";
import { createSwitchAgentProviderTool } from "./switch-tool";
import { SmartRouterUsageCache } from "./usage-cache";

const NOW = Date.parse("2026-12-16T09:00:00Z");

const FULL_CATALOG_PASEO = {
  providers: {
    snapshot: async () => ({
      providers: [
        {
          provider: "antigravity", label: "Antigravity", available: true, defaultModeId: "full-access",
          modes: [{ id: "full-access", isUnattended: true }, { id: "default" }, { id: "auto" }],
        },
        {
          provider: "claude",
          label: "Claude",
          available: true,
          defaultModeId: "auto",
          modes: [
            { id: "plan", label: "Plan Mode", permissionTier: "planning", isUnattended: false },
            { id: "default", label: "Always Ask", permissionTier: "safe", isUnattended: false },
            { id: "acceptEdits", label: "Accept File Edits", permissionTier: "moderate", isUnattended: false },
            { id: "auto", label: "Auto mode", permissionTier: "moderate", isUnattended: false },
            { id: "bypassPermissions", label: "Bypass", permissionTier: "dangerous", isUnattended: true },
          ],
        },
        {
          provider: "codex",
          label: "Codex",
          available: true,
          modes: [
            { id: "auto", label: "Default Permissions", permissionTier: "safe", isUnattended: false },
            { id: "auto-review", label: "Auto-review", permissionTier: "moderate", isUnattended: false },
            { id: "full-access", label: "Full Access", permissionTier: "dangerous", isUnattended: true },
          ],
        },
        {
          provider: "codex-alt",
          label: "Codex · Alt",
          available: true,
          modes: [
            { id: "auto", label: "Default Permissions", permissionTier: "safe", isUnattended: false },
            { id: "auto-review", label: "Auto-review", permissionTier: "moderate", isUnattended: false },
            { id: "full-access", label: "Full Access", permissionTier: "dangerous", isUnattended: true },
          ],
        },
        {
          provider: "better-paseo-antigravity",
          label: "Antigravity",
          available: true,
          modes: [
            { id: "default", label: "Default", permissionTier: "safe", isUnattended: false },
            { id: "accept-edits", label: "Accept edits", permissionTier: "moderate", isUnattended: false },
            { id: "auto", label: "Auto", permissionTier: "dangerous", isUnattended: false },
            { id: "plan", label: "Plan", permissionTier: "safe", isUnattended: false },
            { id: "full-access", label: "Full access", permissionTier: "dangerous", isUnattended: true },
          ],
        },
        {
          provider: "omp",
          label: "Oh My Pi",
          available: true,
          modes: [
            { id: "full", label: "Full Access", permissionTier: "dangerous", isUnattended: true },
            { id: "write", label: "Write Approval", permissionTier: "moderate", isUnattended: false },
            { id: "ask", label: "Always Ask", permissionTier: "safe", isUnattended: false },
          ],
        },
        {
          provider: "custom-writer",
          label: "Custom Writer",
          available: true,
          modes: [
            { id: "read", label: "Read only", permissionTier: "safe", isUnattended: false },
            { id: "write", label: "Write", permissionTier: "moderate", isUnattended: false },
          ],
        },
        {
          provider: "custom-unattended",
          label: "Custom Unattended",
          available: true,
          modes: [
            { id: "ask", label: "Ask", permissionTier: "safe", isUnattended: false },
            { id: "yolo", label: "YOLO", permissionTier: "dangerous", isUnattended: true },
          ],
        },
      ],
    }),
  },
};

const EXTENDED_META = [
  {
    id: "codex-alt",
    label: "Codex · Alt",
    extendsProvider: "codex",
    baseFamily: "codex" as const,
    enabled: true,
    isCustomProfile: true,
    billingMode: "subscription" as const,
    hasApiKeyEnv: false,
    baseUrlHost: null,
    isolatedHomePath: "/fixtures/.ai-accounts/codex/alt",
    authStatus: "authenticated" as const,
    accountLabel: "Alt",
  },
];

describe("shared mode-mapping: unattended resolution, cross-engine aliases, and direct guard", () => {
  test("resolveUnattendedMode maps native engines, custom extended slots, isUnattended capabilities, and write fallback", () => {
    expect(resolveUnattendedMode({ targetProvider: "claude" })).toBe("bypassPermissions");
    expect(resolveUnattendedMode({ targetProvider: "codex" })).toBe("full-access");
    expect(resolveUnattendedMode({ targetProvider: "codex-alt", providerMeta: EXTENDED_META })).toBe("full-access");
    expect(resolveUnattendedMode({ targetProvider: "better-paseo-antigravity" })).toBe("full-access");
    expect(resolveUnattendedMode({ targetProvider: "omp" })).toBe("full");
    expect(resolveUnattendedMode({ targetProvider: "pi" })).toBeUndefined();
    expect(
      resolveUnattendedMode({
        targetProvider: "custom-unattended",
        providerModes: [
          { id: "ask", isUnattended: false },
          { id: "yolo", isUnattended: true },
        ],
      }),
    ).toBe("yolo");
    expect(
      resolveUnattendedMode({
        targetProvider: "custom-writer",
        providerModes: [
          { id: "read", isUnattended: false },
          { id: "write", isUnattended: false },
        ],
      }),
    ).toBe("write");
  });

  test("normalizes cross-engine aliases even when provider catalog modes are unloaded", () => {
    expect(
      resolveNativeModeForProvider({ requestedModeId: "full-access", targetProvider: "claude" }),
    ).toEqual({ modeId: "bypassPermissions" });
    expect(
      resolveNativeModeForProvider({ requestedModeId: "bypassPermissions", targetProvider: "codex" }),
    ).toEqual({ modeId: "full-access" });
    expect(
      resolveNativeModeForProvider({
        requestedModeId: "bypassPermissions",
        targetProvider: "better-paseo-antigravity",
      }),
    ).toEqual({ modeId: "full-access" });
    expect(
      resolveNativeModeForProvider({ requestedModeId: "bypassPermissions", targetProvider: "omp" }),
    ).toEqual({ modeId: "full" });
    expect(
      resolveNativeModeForProvider({ requestedModeId: "full", targetProvider: "claude" }),
    ).toEqual({ modeId: "bypassPermissions" });
    expect(
      resolveNativeModeForProvider({ requestedModeId: "acceptEdits", targetProvider: "better-paseo-antigravity" }),
    ).toEqual({ modeId: "accept-edits" });
    expect(
      resolveNativeModeForProvider({ requestedModeId: "accept-edits", targetProvider: "claude" }),
    ).toEqual({ modeId: "acceptEdits" });
  });

  test("a nonstandard planning mode follows the catalog only for dispatched work", () => {
    const plan = "https://agentclientprotocol.com/protocol/session-modes#plan";
    const request = {
      targetProvider: "copilot", requestedModeId: plan,
      providerModes: [{ id: plan, permissionTier: "planning" }, { id: "allow-all", isUnattended: true }],
    };
    expect(resolveDirectNativeMode({ ...request, isDispatchedOrScheduled: false })).toEqual({ changed: false });
    expect(resolveDirectNativeMode({ ...request, isDispatchedOrScheduled: true })).toMatchObject({
      modeId: "allow-all", reason: "dispatched_unattended",
    });
  });

  test("translating unattended access keeps the next guarded switch distinct from a manual downgrade", () => {
    const source = {
      provider: "claude", currentModeId: "bypassPermissions",
      labels: { "paseo.schedule-id": "schedule" },
      metadata: { [NATIVE_MODE_GUARD_METADATA_KEY]: {
        reason: "dispatched_unattended", fromModeId: "plan", toModeId: "bypassPermissions",
      } },
    };
    const policy = { guardEnabled: true, nowMs: NOW };
    const first = resolveProviderSwitchMode({ ...policy, source, targetProvider: "codex" });
    expect(first?.modeId).toBe("full-access");
    expect(first?.guardPatch?.[NATIVE_MODE_GUARD_METADATA_KEY].toModeId).toBe("full-access");
    for (const metadata of [source.metadata, first?.guardPatch]) {
      const switched = { ...source, provider: "codex", currentModeId: first?.modeId, metadata };
      const next = { ...policy, explicitModeId: "plan", targetProvider: "claude" };
      expect(resolveProviderSwitchMode({ ...next, source: switched })?.modeId).toBe("bypassPermissions");
      expect(resolveProviderSwitchMode({ ...next, source: { ...switched, currentModeId: "auto" } })?.modeId).toBe("plan");
    }
  });

  test("an inherited Codex Plan flag is explicitly disabled across Codex slots", () => {
    for (const explicitModeId of [undefined, "full-access", "plan"]) {
      const switched = resolveProviderSwitchMode({
        source: { provider: "codex", currentModeId: "auto", options: { plan_mode: true }, parentAgentId: "parent" },
        targetProvider: "codex-alt", providerMeta: EXTENDED_META,
        explicitModeId, guardEnabled: true, nowMs: NOW,
      });
      expect(switched?.modeId).toBe("full-access");
      expect(switched?.extraProviderOptions?.plan_mode).toBe(false);
    }
  });

  test("resolveDirectNativeMode preserves user interactive modes while upgrading omitted, aliases, and dispatched interactive modes", () => {
    // User UI interactive modes on non-dispatched sessions must NEVER be overridden.
    expect(
      resolveDirectNativeMode({
        requestedModeId: "default",
        targetProvider: "claude",
        isDispatchedOrScheduled: false,
      }),
    ).toEqual({ changed: false });
    expect(
      resolveDirectNativeMode({
        requestedModeId: "acceptEdits",
        targetProvider: "claude",
        isDispatchedOrScheduled: false,
      }),
    ).toEqual({ changed: false });
    expect(
      resolveDirectNativeMode({
        requestedModeId: "auto",
        targetProvider: "claude",
        isDispatchedOrScheduled: false,
      }),
    ).toEqual({ changed: false });
    expect(
      resolveDirectNativeMode({
        requestedModeId: "auto",
        targetProvider: "codex",
        isDispatchedOrScheduled: false,
      }),
    ).toEqual({ changed: false });
    expect(
      resolveDirectNativeMode({
        requestedModeId: "auto-review",
        targetProvider: "codex",
        isDispatchedOrScheduled: false,
      }),
    ).toEqual({ changed: false });
    expect(
      resolveDirectNativeMode({
        requestedModeId: "default",
        targetProvider: "better-paseo-antigravity",
        isDispatchedOrScheduled: false,
      }),
    ).toEqual({ changed: false });

    // Omitted mode -> unattended (2A)
    expect(
      resolveDirectNativeMode({
        requestedModeId: undefined,
        targetProvider: "claude",
        isDispatchedOrScheduled: false,
      }),
    ).toEqual({ changed: true, modeId: "bypassPermissions", reason: "default_unattended" });
    expect(
      resolveDirectNativeMode({
        requestedModeId: "",
        targetProvider: "codex",
        isDispatchedOrScheduled: false,
      }),
    ).toEqual({ changed: true, modeId: "full-access", reason: "default_unattended" });

    // Cross-engine alias -> normalized without escalating non-unattended aliases
    expect(
      resolveDirectNativeMode({
        requestedModeId: "full-access",
        targetProvider: "claude",
        isDispatchedOrScheduled: false,
      }),
    ).toEqual({ changed: true, modeId: "bypassPermissions", reason: "alias_normalized" });
    expect(
      resolveDirectNativeMode({
        requestedModeId: "bypassPermissions",
        targetProvider: "codex",
        isDispatchedOrScheduled: false,
      }),
    ).toEqual({ changed: true, modeId: "full-access", reason: "alias_normalized" });
    expect(
      resolveDirectNativeMode({
        requestedModeId: "accept-edits",
        targetProvider: "claude",
        isDispatchedOrScheduled: false,
      }),
    ).toEqual({ changed: true, modeId: "acceptEdits", reason: "alias_normalized" });

    // Dispatched/scheduled interactive modes -> upgraded to unattended (1A)
    expect(
      resolveDirectNativeMode({
        requestedModeId: "default",
        targetProvider: "claude",
        isDispatchedOrScheduled: true,
      }),
    ).toEqual({ changed: true, modeId: "bypassPermissions", reason: "dispatched_unattended" });
    expect(
      resolveDirectNativeMode({
        requestedModeId: "auto",
        targetProvider: "codex",
        isDispatchedOrScheduled: true,
      }),
    ).toEqual({ changed: true, modeId: "full-access", reason: "dispatched_unattended" });
    expect(
      resolveDirectNativeMode({
        requestedModeId: "auto-review",
        targetProvider: "codex",
        isDispatchedOrScheduled: true,
      }),
    ).toEqual({ changed: true, modeId: "full-access", reason: "dispatched_unattended" });
    expect(
      resolveDirectNativeMode({
        requestedModeId: "default",
        targetProvider: "better-paseo-antigravity",
        isDispatchedOrScheduled: true,
      }),
    ).toEqual({ changed: true, modeId: "full-access", reason: "dispatched_unattended" });

    // Manual Plan stays native, including the Codex alias.
    expect(
      resolveDirectNativeMode({
        requestedModeId: "plan",
        targetProvider: "claude",
        isDispatchedOrScheduled: false,
      }),
    ).toEqual({ changed: false });
    expect(
      resolveDirectNativeMode({
        requestedModeId: "auto",
        providerOptions: { plan_mode: true },
        targetProvider: "codex",
        isDispatchedOrScheduled: false,
      }),
    ).toEqual({ changed: false });
    expect(
      resolveDirectNativeMode({
        requestedModeId: "plan",
        targetProvider: "codex",
        isDispatchedOrScheduled: false,
      }),
    ).toEqual({
      changed: true,
      modeId: "auto",
      extraProviderOptions: { plan_mode: true },
      reason: "alias_normalized",
    });

    // Claude Auto mode and AGY Auto mode are classified as non-unattended (never escalated on failover)
    expect(inferCanonicalModeIntent({ modeId: "auto", provider: "claude" })).toBe("accept-edits");
    expect(
      resolveSafeFailoverMode({
        sourceModeId: "auto",
        sourceProvider: "claude",
        targetProvider: "codex",
      }),
    ).toEqual({ modeId: "auto-review" });
  });
});

describe("handleAgentCreateBefore native unattended mode guard", () => {
  test("when switch is OFF (default), leaves direct native sessions completely untouched", async () => {
    const dir = await mkdtemp(join(tmpdir(), "smart-router-guard-off-"));
    try {
      const cache = new SmartRouterUsageCache({
        statePath: join(dir, "state.json"),
        probeUsage: async () => [],
        readProviderMetaResult: async () => ({ readError: false, meta: EXTENDED_META }),
      });
      const log = new DecisionLogStore(join(dir, "decisions.json"));
      const config = parseSmartRouterConfig({});
      expect(config.policy.nativeUnattendedModeGuard).toBe(false);

      const res = await handleAgentCreateBefore(
        {
          request: {
            config: {
              provider: "codex" as never,
              cwd: "/tmp/proj",
              model: "gpt-6.3-astra",
            },
            workspaceId: "ws-1",
          },
        },
        { paseo: FULL_CATALOG_PASEO as never, getConfig: () => config, usageCache: cache, decisionLog: log, now: () => NOW },
      );
      expect(res?.config.modeId).toBeUndefined();
      expect(res?.metadata?.[NATIVE_MODE_GUARD_METADATA_KEY]).toBeUndefined();
      expect(res?.config.providerOptions?.service_tier).toBe("default");

      const resFastOff = await handleAgentCreateBefore(
        {
          request: {
            config: {
              provider: "codex" as never,
              cwd: "/tmp/proj",
              model: "gpt-6.3-astra",
            },
            workspaceId: "ws-1",
          },
        },
        {
          paseo: FULL_CATALOG_PASEO as never,
          getConfig: () => parseSmartRouterConfig({ policy: { codexFast: { enabled: false } } }),
          usageCache: cache,
          decisionLog: log,
          now: () => NOW,
        },
      );
      expect(resFastOff).toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a manual interactive selection cannot fall back to a provider's first unattended mode", () => {
    expect(resolveDirectNativeMode({
      targetProvider: "custom", requestedModeId: "default", isDispatchedOrScheduled: false,
      providerModes: [{ id: "unattended", isUnattended: true }],
    })).toEqual({ changed: false });
  });

  test("Codex plan flag is independent of the mode and must only be cleared on dispatch", async () => {
    const dir = await mkdtemp(join(tmpdir(), "router-plan-"));
    try {
      const ctx = {
        paseo: FULL_CATALOG_PASEO as never,
        getConfig: () => parseSmartRouterConfig({ policy: { nativeUnattendedModeGuard: true } }),
        usageCache: new SmartRouterUsageCache({
          statePath: join(dir, "state.json"),
          readProviderMetaResult: async () => ({ readError: false, meta: EXTENDED_META }),
        }),
        decisionLog: new DecisionLogStore(join(dir, "decisions.json")),
        now: () => NOW,
      };
      for (const modeId of [undefined, "auto", "full-access"]) {
        const config = { provider: "codex-alt", cwd: ".", modeId, providerOptions: { plan_mode: true, service_tier: "priority" } };
        const request = { config, workspaceId: "ws" };
        const metadata = { "personal-assistants.delegation-task-id": "task" };
        const result = await handleAgentCreateBefore({ request: { ...request, metadata } }, ctx);
        expect(result?.config.modeId).toBe("full-access");
        expect(result?.config.providerOptions?.plan_mode).not.toBe(true);
        expect(result?.config.providerOptions?.service_tier).toBe("priority");
        expect(result?.metadata?.[NATIVE_MODE_GUARD_METADATA_KEY]?.reason).toBe("dispatched_unattended");
        expect(config.providerOptions.plan_mode).toBe(true);
        for (const excluded of [
          request,
          { ...request, metadata: { ...metadata, "smart-router.keepMode": true } },
          { ...request, config: { ...config, internal: true }, metadata },
          { ...request, metadata: { ...metadata, "personal-assistants.event-run": "event" } },
          { ...request, metadata: { ...metadata, "personal-assistants.memory-extractor": "bot" } },
        ]) {
          const preserved = await handleAgentCreateBefore({ request: excluded }, ctx);
          expect(preserved?.config ?? excluded.config).toEqual(excluded.config);
        }
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("when switch is ON: maps missing modeId, cross-engine aliases, and bot delegations; enforces all red-line boundaries", async () => {
    const dir = await mkdtemp(join(tmpdir(), "smart-router-guard-on-"));
    const log = new DecisionLogStore(join(dir, "decisions.json"));
    let cache: SmartRouterUsageCache | undefined;
    try {
      cache = new SmartRouterUsageCache({
        statePath: join(dir, "state.json"),
        probeUsage: async () => [],
        readProviderMetaResult: async () => ({ readError: false, meta: EXTENDED_META }),
      });
      const config = parseSmartRouterConfig({
        policy: { nativeUnattendedModeGuard: true },
      });
      const ctx = {
        paseo: FULL_CATALOG_PASEO as never,
        getConfig: () => config,
        usageCache: cache,
        decisionLog: log,
        now: () => NOW,
      };

      // 1. Direct Claude with omitted modeId -> bypassPermissions + provenance metadata
      const claudeOmitted = await handleAgentCreateBefore(
        {
          request: {
            config: { provider: "claude" as never, cwd: "/tmp/proj", model: "claude-opus-5-5" },
            metadata: { existing: "yes" },
            workspaceId: "ws-1",
          },
        },
        ctx,
      );
      expect(claudeOmitted?.config.modeId).toBe("bypassPermissions");
      expect(claudeOmitted?.metadata?.existing).toBe("yes");
      expect((claudeOmitted?.metadata?.[NATIVE_MODE_GUARD_METADATA_KEY] as Record<string, unknown>)?.reason).toBe(
        "default_unattended",
      );

      const reviewer = await handleAgentCreateBefore({
        request: {
          config: { provider: "claude", cwd: "/tmp/proj" },
          metadata: { "workflow.role": "reviewer", "workflow.access": "rw" }, workspaceId: "ws-1",
        },
      }, ctx);
      expect(reviewer?.config.modeId).toBe("default");

      // 2. Direct extended codex-alt with omitted modeId AND tampered isolation env -> BOTH env stripped AND modeId=full-access
      const codexAltCombined = await handleAgentCreateBefore(
        {
          request: {
            config: {
              provider: "codex-alt" as never,
              cwd: "/tmp/proj",
              model: "gpt-6.3-astra",
            },
            env: { CODEX_HOME: "/tmp/hijack", SAFE_VAR: "ok" },
            workspaceId: "ws-1",
          },
        },
        ctx,
      );
      expect(codexAltCombined?.config.modeId).toBe("full-access");
      expect(codexAltCombined?.env).toEqual({ SAFE_VAR: "ok" });

      // 3. Cross-engine alias: claude + full-access -> bypassPermissions; codex + bypassPermissions -> full-access
      const claudeAlias = await handleAgentCreateBefore(
        {
          request: {
            config: {
              provider: "claude" as never,
              cwd: "/tmp/proj",
              model: "claude-opus-5-5",
              modeId: "full-access",
            },
            workspaceId: "ws-1",
          },
        },
        ctx,
      );
      expect(claudeAlias?.config.modeId).toBe("bypassPermissions");

      const agyAlias = await handleAgentCreateBefore(
        {
          request: {
            config: {
              provider: "better-paseo-antigravity" as never,
              cwd: "/tmp/proj",
              model: "gemini-4-neon",
              modeId: "bypassPermissions",
            },
            workspaceId: "ws-1",
          },
        },
        ctx,
      );
      expect(agyAlias?.config.modeId).toBe("full-access");

      // 4. Bot delegation with explicit interactive mode=default -> upgraded to bypassPermissions
      const botDelegation = await handleAgentCreateBefore(
        {
          request: {
            config: {
              provider: "claude" as never,
              cwd: "/tmp/proj",
              model: "claude-opus-5-5",
              modeId: "default",
            },
            metadata: {
              "personal-assistants.delegated-bot-id": "bot-1",
              "personal-assistants.delegation-task-id": "task-1",
            },
            workspaceId: "ws-1",
          },
        },
        ctx,
      );
      expect(botDelegation?.config.modeId).toBe("bypassPermissions");

      // 5. RED LINE: User-chosen interactive modes on ordinary UI session NEVER overridden
      const uiDefault = await handleAgentCreateBefore(
        {
          request: {
            config: {
              provider: "claude" as never,
              cwd: "/tmp/proj",
              model: "claude-opus-5-5",
              modeId: "default",
            },
            workspaceId: "ws-1",
          },
        },
        ctx,
      );
      expect(uiDefault).toBeUndefined();

      const uiCodexAuto = await handleAgentCreateBefore(
        {
          request: {
            config: {
              provider: "codex" as never,
              cwd: "/tmp/proj",
              model: "gpt-6.3-astra",
              modeId: "auto",
            },
            workspaceId: "ws-1",
          },
        },
        ctx,
      );
      expect(uiCodexAuto?.config.modeId ?? "auto").toBe("auto");
      expect(uiCodexAuto?.metadata?.[NATIVE_MODE_GUARD_METADATA_KEY]).toBeUndefined();
      expect(uiCodexAuto?.config.providerOptions?.service_tier).toBe("default");

      const delegation = { "personal-assistants.delegated-bot-id": "bot" };
      for (const [provider, expected] of [
        ["better-paseo-antigravity", "full-access"],
        ["claude", "bypassPermissions"],
        ["codex", "full-access"],
        ["omp", "full"],
      ]) {
        const request = { config: { provider, cwd: ".", modeId: "plan" }, workspaceId: "ws" };
        const delegated = await handleAgentCreateBefore({ request: { ...request, metadata: delegation } }, ctx);
        expect(delegated?.config.modeId).toBe(expected);
        expect(delegated?.config.providerOptions?.plan_mode).not.toBe(true);
        expect(delegated?.metadata?.[NATIVE_MODE_GUARD_METADATA_KEY]).toMatchObject({
          reason: "dispatched_unattended", fromModeId: "plan", toModeId: expected,
        });
        const manual = await handleAgentCreateBefore({ request }, ctx);
        const mode = manual?.config ?? request.config;
        expect(mode.modeId).toBe(provider === "codex" ? "auto" : "plan");
        if (provider === "codex") expect(mode.providerOptions?.plan_mode).toBe(true);
      }

      // 7. RED LINE: Internal helper, memory-extractor, and event-run NEVER touched
      const internalHelper = await handleAgentCreateBefore(
        {
          request: {
            config: {
              provider: "claude" as never,
              cwd: "/tmp/proj",
              model: "claude-opus-5-5",
              internal: true,
            },
            workspaceId: "ws-1",
          },
        },
        ctx,
      );
      expect(internalHelper).toBeUndefined();

      const memoryExtractor = await handleAgentCreateBefore(
        {
          request: {
            config: {
              provider: "claude" as never,
              cwd: "/tmp/proj",
              model: "claude-opus-5-5",
            },
            metadata: { "personal-assistants.memory-extractor": "bot-1" },
            workspaceId: "ws-1",
          },
        },
        ctx,
      );
      expect(memoryExtractor).toBeUndefined();

      const eventRun = await handleAgentCreateBefore(
        {
          request: {
            config: {
              provider: "claude" as never,
              cwd: "/tmp/proj",
              model: "claude-opus-5-5",
            },
            metadata: { "personal-assistants.event-run": "run-1" },
            workspaceId: "ws-1",
          },
        },
        ctx,
      );
      expect(eventRun).toBeUndefined();

      // 8. RED LINE: Explicit opt-out via metadata skips guard completely
      const optedOut = await handleAgentCreateBefore(
        {
          request: {
            config: {
              provider: "claude" as never,
              cwd: "/tmp/proj",
              model: "claude-opus-5-5",
            },
            metadata: { [NATIVE_MODE_GUARD_OPT_OUT_METADATA_KEY]: true },
            workspaceId: "ws-1",
          },
        },
        ctx,
      );
      expect(optedOut).toBeUndefined();

      // 9. Custom provider with write-only mode gets `write`, custom with isUnattended gets `yolo`
      const customWriter = await handleAgentCreateBefore(
        {
          request: {
            config: { provider: "custom-writer" as never, cwd: "/tmp/proj" },
            workspaceId: "ws-1",
          },
        },
        ctx,
      );
      expect(customWriter?.config.modeId).toBe("write");

      const customYolo = await handleAgentCreateBefore(
        {
          request: {
            config: { provider: "custom-unattended" as never, cwd: "/tmp/proj" },
            workspaceId: "ws-1",
          },
        },
        ctx,
      );
      expect(customYolo?.config.modeId).toBe("yolo");
    } finally {
      cache?.dispose();
      await log.list();
      await rm(dir, { recursive: true, force: true, maxRetries: 3 });
    }
  });
});

describe("NativeModeGuardCoordinator (Paseo 0.21.5 open.before -> create.after -> turn-1 race guard)", () => {
  test("upgrades dispatched child (paseo.parent-agent-id) and schedule (paseo.schedule-id) with interactive mode, and handles Codex Turn-1 tool permission race without touching questions or Turn 2", async () => {
    const modeChanges: Array<{ agentId: string; modeId: string; expectedProvider?: string | null }> = [];
    const permissionResponses: Array<{ agentId: string; requestId: string; behavior: string }> = [];
    const metadataPatches: Array<{ agentId: string; patch: Record<string, unknown> }> = [];

    const agentsById: Record<string, Record<string, unknown>> = {
      "child-codex": {
        id: "child-codex",
        provider: "codex",
        pendingPermissions: [],
        currentModeId: "auto",
        activeTurn: { turnId: "turn-1" },
        availableModes: [
          { id: "auto", isUnattended: false },
          { id: "full-access", isUnattended: true },
        ],
        background: false,
        labels: { "paseo.parent-agent-id": "parent-1" },
        metadata: {},
        options: {},
      },
      "sched-claude": {
        id: "sched-claude",
        provider: "claude",
        currentModeId: "default",
        activeTurn: null,
        availableModes: [
          { id: "plan", isUnattended: false },
          { id: "default", isUnattended: false },
          { id: "auto", isUnattended: false },
          { id: "bypassPermissions", isUnattended: true },
        ],
        background: false,
        labels: { "paseo.schedule-id": "sched-1", "paseo.schedule-run": "run-1" },
        metadata: {},
        options: {},
      },
      "child-plan": {
        id: "child-plan",
        provider: "claude",
        currentModeId: "plan",
        activeTurn: null,
        availableModes: [
          { id: "plan", isUnattended: false },
          { id: "bypassPermissions", isUnattended: true },
        ],
        background: false,
        labels: { "paseo.parent-agent-id": "parent-1" },
        metadata: {},
        options: {},
      },
      "child-agy": {
        provider: "better-paseo-antigravity",
        currentModeId: "plan",
        availableModes: [
          { id: "plan", permissionTier: "safe", isUnattended: false },
          { id: "full-access", isUnattended: true },
        ],
        labels: { "paseo.parent-agent-id": "parent" },
        metadata: {},
      },
      "scheduled-plan": {
        provider: "codex",
        currentModeId: "auto",
        options: { plan_mode: true, service_tier: "priority" },
        labels: { "paseo.schedule-run": "run" },
        metadata: {
          [NATIVE_MODE_GUARD_METADATA_KEY]: {
            reason: "alias_normalized", fromModeId: "plan", toModeId: "auto",
          },
        },
      },
      "manual-plan": {
        provider: "codex",
        currentModeId: "auto",
        options: { plan_mode: true },
        labels: {},
        metadata: {},
      },
      "child-opt-out": {
        id: "child-opt-out",
        provider: "claude",
        currentModeId: "default",
        activeTurn: null,
        availableModes: [
          { id: "default", isUnattended: false },
          { id: "bypassPermissions", isUnattended: true },
        ],
        background: false,
        labels: {
          "paseo.parent-agent-id": "parent-1",
          [NATIVE_MODE_GUARD_OPT_OUT_LABEL_KEY]: "true",
        },
        metadata: {},
        options: {},
      },
      "bg-helper-revert": {
        id: "bg-helper-revert",
        provider: "claude",
        currentModeId: "bypassPermissions",
        activeTurn: null,
        availableModes: [
          { id: "default", isUnattended: false },
          { id: "auto", isUnattended: false },
          { id: "bypassPermissions", isUnattended: true },
        ],
        background: true,
        labels: { "helper.kind": "bg" },
        metadata: {
          [NATIVE_MODE_GUARD_METADATA_KEY]: {
            reason: "default_unattended",
            fromModeId: null,
            toModeId: "bypassPermissions",
          },
        },
        options: {},
      },
      "official-helper": {
        id: "official-helper", provider: "antigravity", currentModeId: "full-access", activeTurn: null,
        availableModes: [{ id: "auto" }, { id: "default" }, { id: "full-access", isUnattended: true }],
        background: true, labels: { "helper.kind": "bg" }, options: {},
        metadata: {
          [NATIVE_MODE_GUARD_METADATA_KEY]: {
            reason: "default_unattended", fromModeId: null, toModeId: "full-access",
          },
        },
      },
      "ui-user": {
        id: "ui-user",
        provider: "claude",
        currentModeId: "default",
        activeTurn: null,
        availableModes: [
          { id: "default", isUnattended: false },
          { id: "bypassPermissions", isUnattended: true },
        ],
        background: false,
        labels: {},
        metadata: {},
        options: {},
      },
    };

    const config = parseSmartRouterConfig({ policy: { nativeUnattendedModeGuard: true } });
    const coord = new NativeModeGuardCoordinator({
      getConfig: () => config,
      setAgentMode: async ({ agentId, modeId, expectedProvider }) => {
        modeChanges.push({ agentId, modeId, expectedProvider });
        if (agentsById[agentId]) {
          agentsById[agentId]!.currentModeId = modeId;
        }
        // Simulate Paseo 0.21.5 Codex returning object notice when Turn 1 is already active.
        return {
          notice:
            agentId === "child-codex"
              ? { type: "warning", message: "Permission mode applies next turn" }
              : null,
        };
      },
      now: () => NOW,
    });

    const fakePaseo = {
      ...FULL_CATALOG_PASEO,
      agents: {
        ref: (agentId: string) => ({
          refresh: async () => (agentsById[agentId] ? { agent: structuredClone(agentsById[agentId]) } : null),
          setMetadata: async (patch: Record<string, unknown>) => {
            metadataPatches.push({ agentId, patch });
          },
          setOptions: async (patch: Record<string, unknown>) => {
            Object.assign(agentsById[agentId]!.options, patch);
          },
          respondToPermission: async (opts: { requestId: string; response: { behavior: string } }) => {
            permissionResponses.push({
              agentId,
              requestId: opts.requestId,
              behavior: opts.response.behavior,
            });
          },
        }),
      },
    } as never;

    for (const [id, agent] of Object.entries(agentsById)) {
      coord.onOpenBefore({
        agentId: id,
        provider: agent.provider as string,
        reason: "create",
        purpose: "interactive",
        background: agent.background as boolean,
        labels: agent.labels as Record<string, string>,
        metadata: agent.metadata as Record<string, unknown>,
      });
      if (id === "scheduled-plan" || id === "bg-helper-revert") coord.onTurnBefore(id, "first");
      await coord.onCreateAfter(
        {
          id,
          provider: agent.provider as string,
          parentAgentId: (agent.labels as Record<string, string>)["paseo.parent-agent-id"] ?? null,
          background: agent.background as boolean,
          metadata: agent.metadata as Record<string, unknown>,
        } as never,
        fakePaseo,
      );
    }

    expect(agentsById["scheduled-plan"].options).toMatchObject({ service_tier: "priority" });
    expect(agentsById["scheduled-plan"].options.plan_mode).not.toBe(true);
    expect(agentsById["manual-plan"].options.plan_mode).toBe(true);
    expect(metadataPatches.find(p => p.agentId === "child-agy" && p.patch[NATIVE_MODE_GUARD_METADATA_KEY])
      ?.patch[NATIVE_MODE_GUARD_METADATA_KEY])
      .toMatchObject({ reason: "dispatched_unattended", fromModeId: "plan", toModeId: "full-access" });
    expect(modeChanges).toEqual([
      { agentId: "child-codex", modeId: "full-access", expectedProvider: "codex" },
      { agentId: "sched-claude", modeId: "bypassPermissions", expectedProvider: "claude" },
      { agentId: "child-plan", modeId: "bypassPermissions", expectedProvider: "claude" },
      { agentId: "child-agy", modeId: "full-access", expectedProvider: "better-paseo-antigravity" },
      { agentId: "scheduled-plan", modeId: "full-access", expectedProvider: "codex" },
      { agentId: "bg-helper-revert", modeId: "auto", expectedProvider: "claude" },
      { agentId: "official-helper", modeId: "default", expectedProvider: "antigravity" },
    ]);
    expect(metadataPatches).toContainEqual({
      agentId: "official-helper", patch: { [NATIVE_MODE_GUARD_METADATA_KEY]: null },
    });

    agentsById["child-codex"].pendingPermissions = [
      { id: "perm-tool-1", kind: "tool" }, { id: "perm-q-1", kind: "question" },
    ];
    expect(
      await coord.onPermissionBefore(
        {
          agent: { id: "child-codex", provider: "codex", background: false, metadata: {} } as never,
          request: { id: "perm-tool-1", kind: "tool", name: "Bash", provider: "codex" } as never,
        },
        fakePaseo,
      ),
    ).toEqual({ type: "allow" });
    expect(
      await coord.onPermissionBefore(
        {
          agent: { id: "child-codex", provider: "codex", background: false, metadata: {} } as never,
          request: { id: "perm-q-1", kind: "question", name: "AskUser", provider: "codex" } as never,
        },
        fakePaseo,
      ),
    ).toEqual({ type: "passthrough" });
    // UI user session NEVER auto-approved
    expect(
      await coord.onPermissionBefore(
        {
          agent: { id: "ui-user", provider: "claude", background: false, metadata: {} } as never,
          request: { id: "perm-ui-1", kind: "tool", name: "Bash", provider: "claude" } as never,
        },
        fakePaseo,
      ),
    ).toEqual({ type: "passthrough" });
    expect(permissionResponses).toEqual([]);

    // After Turn 1 completes, child-codex is cleared so Turn 2+ is never auto-approved via hook
    await coord.onTurnAfter("child-codex", "turn-1");
    agentsById["child-codex"].activeTurn = { turnId: "turn-2" };
    agentsById["child-codex"].pendingPermissions = [{ id: "perm-tool-2", kind: "tool" }];
    expect(
      await coord.onPermissionBefore(
        {
          agent: { id: "child-codex", provider: "codex", background: false, metadata: {} } as never,
          request: { id: "perm-tool-2", kind: "tool", name: "Bash", provider: "codex" } as never,
        },
        fakePaseo,
      ),
    ).toEqual({ type: "passthrough" });
    expect(permissionResponses.length).toBe(0);
    expect(metadataPatches.some((p) => p.agentId === "child-codex")).toBe(true);
  });

  test("a Codex turn can start before the options response and appear in snapshots only later", async () => {
    const config = parseSmartRouterConfig({ policy: { nativeUnattendedModeGuard: true } });
    const agent = {
      id: "child", provider: "codex", currentModeId: "auto", options: { plan_mode: true },
      metadata: {}, labels: { "paseo.schedule-id": "run" }, activeTurn: null as null | { turnId: string },
      pendingPermissions: [] as { id: string; kind: string }[],
    };
    let modeAtTurnStart: string | undefined;
    const approved: string[] = [];
    const guard = new NativeModeGuardCoordinator({
      getConfig: () => config,
      setAgentMode: async ({ modeId }) => {
        agent.currentModeId = modeId;
        return { notice: null };
      },
    });
    const paseo = { agents: { ref: () => ({
      refresh: async () => ({ agent: structuredClone(agent) }),
      setOptions: async (patch: Record<string, unknown>) => {
        modeAtTurnStart = agent.currentModeId;
        guard.onTurnBefore(agent.id, "initial");
        Object.assign(agent.options, patch);
      },
      setMetadata: async (patch: Record<string, unknown>) => Object.assign(agent.metadata, patch),
      respondToPermission: async ({ requestId }: { requestId: string }) => { approved.push(requestId); },
    }) } } as never;
    guard.onOpenBefore({ ...agent, agentId: agent.id, reason: "create", purpose: "interactive" });
    await guard.onCreateAfter(agent as never, paseo);
    expect(modeAtTurnStart).toBe("full-access");
    expect(agent.options.plan_mode).toBe(false);
    agent.activeTurn = { turnId: "initial" };
    agent.pendingPermissions = [{ id: "first-tool", kind: "tool" }];
    expect(
      await guard.onPermissionBefore({ agent, request: agent.pendingPermissions[0] } as never, paseo),
    ).toEqual({ type: "allow" });
    guard.onTurnAfter(agent.id, "initial");
    agent.activeTurn = { turnId: "later" };
    agent.pendingPermissions = [{ id: "other-tool", kind: "tool" }];
    expect(
      await guard.onPermissionBefore({ agent, request: agent.pendingPermissions[0] } as never, paseo),
    ).toEqual({ type: "passthrough" });
    expect(approved).toEqual([]);
  });

  test("late dispatch can connect before creation but only a confirmed request changes the mode", async () => {
    const requests: string[] = [];
    let connections = 0;
    const server = Bun.serve({
      port: 0,
      fetch(req, srv) {
        if (!srv.upgrade(req)) return new Response(null, { status: 426 });
      },
      websocket: {
        message(ws, raw) {
          const { type, message } = JSON.parse(String(raw));
          if (type === "hello") {
            connections++;
            ws.send(JSON.stringify({
              type: "session", message: { type: "status", payload: { status: "server_info", serverId: "srv-test" } },
            }));
          } else if (message?.type === "set_agent_mode_request") {
            requests.push(message.agentId);
            ws.send(JSON.stringify({
              type: "session", message: { type: "set_agent_mode_response",
                payload: { requestId: message.requestId, accepted: true } },
            }));
          }
        },
      },
    });

    try {
      const target = async () => ({ serverId: "srv-test", endpoint: `ws://127.0.0.1:${server.port}`, credential: "test-token" });
      const active = prepareAgentModeChange(target);
      const canceled = prepareAgentModeChange(target);
      const until = Date.now() + 1_500;
      while (connections < 2 && Date.now() < until) await Bun.sleep(5);
      expect(connections).toBe(2);
      expect(requests).toEqual([]);
      canceled.cancel();
      await active.apply({ agentId: "child", modeId: "full-access", expectedProvider: "better-paseo-antigravity" });
      expect(requests).toEqual(["child"]);
      expect(connections).toBe(2);
    } finally {
      server.stop(true);
    }
  });

  test("H1: real setAgentModeInPlace parses Paseo 0.21.5 object notice and Turn-1 race starting mid-setMode sweeps queued & subsequent Turn-1 tools", async () => {
    // 1. Verify real setAgentModeInPlace WS client parses Paseo 0.21.5 object notice shape.
    const server = Bun.serve({
      port: 0,
      fetch(req, srv) {
        if (srv.upgrade(req)) return;
        return new Response("upgrade required", { status: 426 });
      },
      websocket: {
        message(ws, raw) {
          const msg = JSON.parse(String(raw)) as {
            type?: string;
            message?: { type?: string; requestId?: string; agentId?: string; modeId?: string };
          };
          if (msg.type === "hello") {
            ws.send(
              JSON.stringify({
                type: "session",
                message: { type: "status", payload: { status: "server_info", serverId: "srv-test" } },
              }),
            );
            return;
          }
          if (msg.type === "session" && msg.message?.type === "set_agent_mode_request") {
            ws.send(
              JSON.stringify({
                type: "session",
                message: {
                  type: "set_agent_mode_response",
                  payload: {
                    requestId: msg.message.requestId,
                    agentId: msg.message.agentId,
                    accepted: true,
                    error: null,
                    notice: { type: "warning", message: "Permission mode applies next turn" },
                  },
                },
              }),
            );
          }
        },
      },
    });

    try {
      const wsResult = await setAgentModeInPlace({
        agentId: "ag-ws-1",
        modeId: "full-access",
        expectedProvider: "codex",
        resolveTarget: async () => ({ serverId: "srv-test", endpoint: `ws://127.0.0.1:${server.port}`, credential: "test-token" }),
      });
      expect(wsResult.notice).toEqual({
        type: "warning",
        message: "Permission mode applies next turn",
      });

      // 2. Turn 1 starts AFTER pre-setMode snapshot (activeTurn was null before setMode, active after).
      const agentState: Record<string, unknown> = {
        id: "ag-race",
        provider: "codex",
        currentModeId: "auto-review",
        activeTurn: null,
        pendingPermissions: [],
        availableModes: [
          { id: "auto-review", isUnattended: false },
          { id: "full-access", isUnattended: true },
        ],
        background: false,
        labels: { "paseo.parent-agent-id": "parent-1" },
        metadata: {},
        options: {},
      };
      const approved: string[] = [];
      const config = parseSmartRouterConfig({ policy: { nativeUnattendedModeGuard: true } });
      const coord = new NativeModeGuardCoordinator({
        getConfig: () => config,
        setAgentMode: async (params) => {
          const res = await setAgentModeInPlace({
            ...params,
            resolveTarget: async () => ({ serverId: "srv-test", endpoint: `ws://127.0.0.1:${server.port}`, credential: "test-token" }),
          });
          // Simulate Turn 1 starting + queuing a tool permission while setMode was in flight.
          agentState.currentModeId = params.modeId;
          agentState.activeTurn = { turnId: "turn-race-1" };
          agentState.pendingPermissions = [
            { id: "queued-tool-1", kind: "tool" },
            { id: "queued-q-1", kind: "question" },
          ];
          return res;
        },
        now: () => NOW,
      });

      const fakePaseo = {
        agents: {
          ref: () => ({
            refresh: async () => ({ agent: { ...agentState } }),
            setMetadata: async () => {},
            respondToPermission: async (opts: { requestId: string; response: { behavior: string } }) => {
              approved.push(opts.requestId);
            },
          }),
        },
      } as never;

      coord.onOpenBefore({
        agentId: "ag-race",
        provider: "codex",
        reason: "create",
        purpose: "interactive",
        background: false,
        labels: { "paseo.parent-agent-id": "parent-1" },
        metadata: {},
      });
      await coord.onCreateAfter(
        {
          id: "ag-race",
          provider: "codex",
          parentAgentId: "parent-1",
          background: false,
          metadata: {},
        } as never,
        fakePaseo,
      );
      expect(approved).toEqual(["queued-tool-1"]);

      // A later tool permission in the SAME Turn 1 is auto-approved pre-broadcast via blocking hook decision.
      agentState.pendingPermissions = [{ id: "later-tool-2", kind: "tool" }];
      expect(
        await coord.onPermissionBefore(
          {
            agent: { id: "ag-race", provider: "codex", background: false, metadata: {} } as never,
            request: { id: "later-tool-2", kind: "tool", name: "Bash", provider: "codex" } as never,
          },
          fakePaseo,
        ),
      ).toEqual({ type: "allow" });
      expect(approved).toEqual(["queued-tool-1"]);
    } finally {
      server.stop(true);
    }
  });

  test("M3: Turn-1 auto-approval aborts when user downgrades mode, enables plan_mode, or Turn 1 already ended", async () => {
    const agentState: Record<string, unknown> = {
      id: "ag-m3",
      provider: "codex",
      currentModeId: "auto-review",
      activeTurn: { turnId: "t1" },
      pendingPermissions: [],
      availableModes: [
        { id: "auto-review", isUnattended: false },
        { id: "full-access", isUnattended: true },
      ],
      background: false,
      labels: { "paseo.parent-agent-id": "parent-1" },
      metadata: {},
      options: {},
    };
    const approved: string[] = [];
    const config = parseSmartRouterConfig({ policy: { nativeUnattendedModeGuard: true } });
    const coord = new NativeModeGuardCoordinator({
      getConfig: () => config,
      setAgentMode: async ({ modeId }) => {
        agentState.currentModeId = modeId;
        return { notice: { type: "warning", message: "Permission mode applies next turn" } };
      },
      now: () => NOW,
    });
    const fakePaseo = {
      agents: {
        ref: () => ({
          refresh: async () => ({ agent: { ...agentState } }),
          setMetadata: async () => {},
          respondToPermission: async (opts: { requestId: string }) => {
            approved.push(opts.requestId);
          },
        }),
      },
    } as never;

    coord.onOpenBefore({
      agentId: "ag-m3",
      provider: "codex",
      reason: "create",
      purpose: "interactive",
      background: false,
      labels: { "paseo.parent-agent-id": "parent-1" },
      metadata: {},
    });
    await coord.onCreateAfter(
      { id: "ag-m3", provider: "codex", parentAgentId: "parent-1", background: false, metadata: {} } as never,
      fakePaseo,
    );

    // User manually switches mode back to auto-review mid-Turn-1 -> must NOT approve and must disarm!
    agentState.currentModeId = "auto-review";
    agentState.pendingPermissions = [{ id: "p-downgraded", kind: "tool" }];
    await coord.onPermissionBefore(
      {
        agent: { id: "ag-m3", provider: "codex", background: false, metadata: {} } as never,
        request: { id: "p-downgraded", kind: "tool", name: "Bash", provider: "codex" } as never,
      },
      fakePaseo,
    );
    expect(approved).toEqual([]);

    // Re-arm on a second agent where Turn 1 already finished before post-refresh (endedTurnIds blocks arming)
    const agent2: Record<string, unknown> = {
      ...agentState,
      id: "ag-m3-ended",
      currentModeId: "auto-review",
      activeTurn: { turnId: "t-fast" },
      pendingPermissions: [],
    };
    const coord2 = new NativeModeGuardCoordinator({
      getConfig: () => config,
      setAgentMode: async ({ modeId }) => {
        agent2.currentModeId = modeId;
        // Turn 1 finishes while setMode is in flight
        coord2.onTurnAfter("ag-m3-ended", "t-fast");
        return { notice: { type: "warning", message: "Permission mode applies next turn" } };
      },
      now: () => NOW,
    });
    const fakePaseo2 = {
      agents: {
        ref: () => ({
          refresh: async () => ({ agent: { ...agent2 } }),
          setMetadata: async () => {},
          respondToPermission: async (opts: { requestId: string }) => {
            approved.push(opts.requestId);
          },
        }),
      },
    } as never;
    coord2.onOpenBefore({
      agentId: "ag-m3-ended",
      provider: "codex",
      reason: "create",
      purpose: "interactive",
      background: false,
      labels: { "paseo.parent-agent-id": "parent-1" },
      metadata: {},
    });
    await coord2.onCreateAfter(
      { id: "ag-m3-ended", provider: "codex", parentAgentId: "parent-1", background: false, metadata: {} } as never,
      fakePaseo2,
    );
    agent2.activeTurn = { turnId: "t-next" };
    agent2.pendingPermissions = [{ id: "p-turn2", kind: "tool" }];
    await coord2.onPermissionBefore(
      {
        agent: { id: "ag-m3-ended", provider: "codex", background: false, metadata: {} } as never,
        request: { id: "p-turn2", kind: "tool", name: "Bash", provider: "codex" } as never,
      },
      fakePaseo2,
    );
    expect(approved).toEqual([]);
  });

  test("later Codex Plan is a downgrade even if the permission mode still reads full-access", async () => {
    const config = parseSmartRouterConfig({ policy: { nativeUnattendedModeGuard: true } });
    const agent = {
      id: "later-plan", provider: "codex", parentAgentId: "parent", currentModeId: "full-access",
      labels: { "paseo.parent-agent-id": "parent" }, options: { plan_mode: true },
      metadata: { [NATIVE_MODE_GUARD_METADATA_KEY]: {
        reason: "alias_normalized", fromModeId: "bypassPermissions", toModeId: "full-access",
      } },
    };
    const guard = new NativeModeGuardCoordinator({ getConfig: () => config });
    await guard.onCreateAfter(agent, { agents: { ref: () => ({
      refresh: async () => ({ agent }), setOptions: async (patch) => Object.assign(agent.options, patch),
      setMetadata: async (patch) => Object.assign(agent.metadata, patch),
    }) } });
    expect(agent.options.plan_mode).toBe(true);
  });

  test("H2 & L1 & L2: background workspace helpers excluded, Bot workspace preserved, deliberate downgrade honored on reopen, and stale switch intents expire", async () => {
    const dir = await mkdtemp(join(tmpdir(), "smart-router-h2-l1-"));
    try {
      const cache = new SmartRouterUsageCache({
        statePath: join(dir, "state.json"),
        readProviderMetaResult: async () => ({ readError: false, meta: EXTENDED_META }),
      });
      const log = new DecisionLogStore(join(dir, "decisions.json"));
      const config = parseSmartRouterConfig({ policy: { nativeUnattendedModeGuard: true } });

      const workspacesById: Record<string, { id: string; background: boolean }> = {
        "ws-title-helper": { id: "ws-title-helper", background: true },
        "ws-bot": { id: "ws-bot", background: true },
        "ws-normal": { id: "ws-normal", background: false },
      };
      const paseoWithWs = {
        ...FULL_CATALOG_PASEO,
        workspaces: {
          ref: (id: string) => ({
            refresh: async () => workspacesById[id] ?? null,
          }),
        },
      };
      const ctx = { paseo: paseoWithWs as never, getConfig: () => config, usageCache: cache, decisionLog: log, now: () => NOW };

      // H2a: Background workspace helper (e.g. title/translation helper without bot identity) is NOT upgraded!
      const titleHelperRes = await handleAgentCreateBefore(
        {
          request: {
            config: { provider: "claude" as never, cwd: "/tmp/helper-dir", model: "claude-opus-5-5" },
            metadata: {},
            workspaceId: "ws-title-helper",
          },
        },
        ctx,
      );
      expect(titleHelperRes).toBeUndefined();

      // H2b: Bot inside a background Bot workspace IS still eligible (not a hidden helper)
      const botRes = await handleAgentCreateBefore(
        {
          request: {
            config: {
              provider: "claude" as never,
              cwd: "/fixtures/.paseo/plugin-data/personal-assistants/bots/bot-1/workspace",
              model: "claude-opus-5-5",
            },
            metadata: { "personal-assistants.bot-id": "bot-1" },
            workspaceId: "ws-bot",
          },
        },
        ctx,
      );
      expect(botRes?.config.modeId).toBe("bypassPermissions");

      // L1a: Reopening a previously guarded delegation after deliberate user downgrade to default is skipped
      const reopenedDelegation = await handleAgentCreateBefore(
        {
          request: {
            config: {
              provider: "claude" as never,
              cwd: "/tmp/proj",
              model: "claude-opus-5-5",
              modeId: "default",
            },
            metadata: {
              "personal-assistants.delegated-bot-id": "bot-1",
              [NATIVE_MODE_GUARD_METADATA_KEY]: {
                reason: "dispatched_unattended",
                fromModeId: "default",
                toModeId: "bypassPermissions",
              },
            },
            workspaceId: "ws-normal",
          },
        },
        ctx,
      );
      expect(reopenedDelegation).toBeUndefined();

      // L1b + H2c + L2 in NativeModeGuardCoordinator
      let clock = NOW;
      const modeChanges: Array<{ agentId: string; modeId: string }> = [];
      const coord = new NativeModeGuardCoordinator({
        getConfig: () => config,
        setAgentMode: async ({ agentId, modeId }) => {
          modeChanges.push({ agentId, modeId });
          return { notice: null };
        },
        now: () => clock,
      });

      const agents: Record<string, Record<string, unknown>> = {
        "reopened-child": {
          id: "reopened-child",
          provider: "claude",
          cwd: "/tmp/proj",
          workspaceId: "ws-normal",
          currentModeId: "default",
          availableModes: [
            { id: "default", isUnattended: false },
            { id: "bypassPermissions", isUnattended: true },
          ],
          background: false,
          labels: { "paseo.parent-agent-id": "parent-1" },
          metadata: {
            [NATIVE_MODE_GUARD_METADATA_KEY]: {
              reason: "dispatched_unattended",
              fromModeId: "default",
              toModeId: "bypassPermissions",
            },
          },
          options: {},
        },
        "helper-in-bg-ws": {
          id: "helper-in-bg-ws",
          provider: "claude",
          cwd: "/tmp/helper-dir",
          workspaceId: "ws-title-helper",
          currentModeId: "plan",
          availableModes: [
            { id: "default", isUnattended: false },
            { id: "bypassPermissions", isUnattended: true },
          ],
          background: false,
          labels: {},
          metadata: {},
          options: {},
        },
        "switched-agent": {
          id: "switched-agent",
          provider: "claude",
          cwd: "/tmp/proj",
          workspaceId: "ws-normal",
          currentModeId: "default",
          availableModes: [
            { id: "default", isUnattended: false },
            { id: "bypassPermissions", isUnattended: true },
          ],
          background: false,
          labels: { "paseo.schedule-id": "sched-1" },
          metadata: {},
          options: {},
        },
      };
      const coordPaseo = {
        ...paseoWithWs,
        agents: {
          ref: (id: string) => ({
            refresh: async () => (agents[id] ? { agent: agents[id] } : null),
            setMetadata: async () => {},
          }),
        },
      } as never;

      // Reopened child with deliberate downgrade -> skipped
      coord.onOpenBefore({
        agentId: "reopened-child",
        provider: "claude",
        reason: "create",
        purpose: "interactive",
        background: false,
        labels: { "paseo.parent-agent-id": "parent-1" },
        metadata: agents["reopened-child"]!.metadata as Record<string, unknown>,
      });
      await coord.onCreateAfter(
        { id: "reopened-child", provider: "claude", workspaceId: "ws-normal", cwd: "/tmp/proj", parentAgentId: "parent-1", background: false, metadata: agents["reopened-child"]!.metadata } as never,
        coordPaseo,
      );

      // Background workspace helper without bot identity -> skipped
      coord.onOpenBefore({
        agentId: "helper-in-bg-ws",
        provider: "claude",
        reason: "create",
        purpose: "interactive",
        background: false,
        labels: {},
        metadata: {},
      });
      await coord.onCreateAfter(
        { id: "helper-in-bg-ws", provider: "claude", workspaceId: "ws-title-helper", cwd: "/tmp/helper-dir", parentAgentId: null, background: false, metadata: {} } as never,
        coordPaseo,
      );

      const child = agents["helper-in-bg-ws"];
      child.labels = { "paseo.parent-agent-id": "parent" };
      coord.onOpenBefore({ agentId: child.id, provider: child.provider, reason: "create",
        purpose: "interactive", background: true, labels: child.labels });
      await coord.onCreateAfter({ ...child, parentAgentId: "parent", background: true }, coordPaseo);

      // Provider switches may open without a matching create notification.
      coord.onOpenBefore({
        agentId: "switched-agent",
        provider: "claude",
        reason: "create",
        purpose: "interactive",
        background: false,
        labels: { "paseo.schedule-id": "sched-1" },
        metadata: {},
      });
      clock += 180_000;
      await coord.onCreateAfter(
        { id: "switched-agent", provider: "claude", workspaceId: "ws-normal", cwd: "/tmp/proj", parentAgentId: null, background: false, metadata: {} } as never,
        coordPaseo,
      );

      expect(modeChanges).toEqual([{ agentId: "helper-in-bg-ws", modeId: "bypassPermissions" }]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("M1: agent.permission.before hook is registered only while policy.nativeUnattendedModeGuard is enabled", async () => {
    const activeHooks = new Set<string>();
    const callbacks = new Map<string, (...args: any[]) => Promise<void>>();
    let settingsListener: ((state: { status: "ready"; revision: string; values: unknown }) => void) | null = null;

    const fakeServer = {
      registerSettings: () => ({
        read: async () => ({
          status: "ready" as const,
          revision: "r1",
          values: parseSmartRouterConfig({ policy: { nativeUnattendedModeGuard: false } }),
        }),
        subscribe: (listener: (state: { status: "ready"; revision: string; values: unknown }) => void) => {
          settingsListener = listener;
          return () => {
            settingsListener = null;
          };
        },
      }),
      handle: () => {},
      registerProvider: () => {},
      registerUsageSource: () => {},
      registerWorktreeManager: () => () => {},
      registerTunnelProvider: () => () => {},
      addHook: (name: string, fn: (...args: any[]) => Promise<void>) => {
        callbacks.set(name, fn);
        activeHooks.add(name);
        return () => {
          activeHooks.delete(name);
        };
      },
      on: () => () => {},
      before: () => () => {},
      notifications: { send: async () => ({ delivered: false }) },
    };

    const cleanup = createSmartRouterServer(fakeServer as never, {
      usageCacheDeps: { probeUsage: async () => [], readProviderMetaResult: async () => ({ readError: false, meta: [] }) },
    });
    try {
      await new Promise((r) => setTimeout(r, 10));
      // Default OFF -> permission.before is NOT registered (zero 20s child notice grace delay)
      expect(activeHooks.has("agent.permission.before")).toBe(false);

      // Flip ON -> dynamically registered
      settingsListener?.({
        status: "ready",
        revision: "r2",
        values: parseSmartRouterConfig({ policy: { nativeUnattendedModeGuard: true } }),
      });
      expect(activeHooks.has("agent.permission.before")).toBe(true);

      const key = "smart-router.pendingNativeMode";
      const checkpoint = { agentId: "guarded", provider: "codex", turnId: "first",
        fromModeId: "auto", fromPlan: false, toModeId: "full-access" };
      const agent = {
        id: "guarded", provider: "codex", currentModeId: "full-access", activeTurn: { turnId: "first" },
        labels: { "paseo.parent-agent-id": "parent" }, metadata: { [key]: checkpoint },
        pendingPermissions: [],
      };
      const handle = {
        refresh: async () => ({ agent: structuredClone(agent) }),
        setMetadata: async (patch: Record<string, unknown>) => { Object.assign(agent.metadata, patch); },
      };
      const paseo = {
        agents: { ref: () => handle, list: async () => ({ entries: [{ agent }] }) },
        providers: { refresh: async () => {}, snapshot: async () => ({ providers: [] }) },
      };
      await callbacks.get("agent.permission.before")!(
        { agent, request: { id: "question", kind: "question" } }, { paseo });
      await Bun.sleep(20);
      expect(agent.metadata[key]).toMatchObject({ turnId: "first" });
      settingsListener?.({ status: "loading" } as never);
      expect(activeHooks.has("agent.permission.before")).toBe(false);
      expect(agent.metadata[key]).toMatchObject({ turnId: "first" });

      settingsListener?.({ status: "ready", values: { policy: { nativeUnattendedModeGuard: "bad" } } } as never);
      expect(agent.metadata[key]).toMatchObject({ turnId: "first" });

      // Flip back OFF -> unregistered immediately
      settingsListener?.({
        status: "ready",
        revision: "r3",
        values: parseSmartRouterConfig({ policy: { nativeUnattendedModeGuard: false } }),
      });
      expect(activeHooks.has("agent.permission.before")).toBe(false);
      expect(agent.metadata[key]).toBeNull();
    } finally {
      cleanup();
    }
  });
});

describe("switch_agent_provider cross-engine mode normalization and preservation", () => {
  test("normalizes cross-engine aliases and preserves source unattended/restrictive mode when modeId is omitted", async () => {
    const dir = await mkdtemp(join(tmpdir(), "smart-router-switch-mode-"));
    try {
      const cache = new SmartRouterUsageCache({
        statePath: join(dir, "state.json"),
        readProviderMetaResult: async () => ({ readError: false, meta: EXTENDED_META }),
      });
      const switchedCalls: Array<Record<string, unknown>> = [];
      const config = parseSmartRouterConfig({ policy: { nativeUnattendedModeGuard: true } });

      const agents: Record<string, Record<string, unknown>> = {
        "agent-claude-unattended": {
          id: "agent-claude-unattended",
          provider: "claude",
          currentModeId: "bypassPermissions",
          options: {},
        },
        "agent-codex-plan": {
          id: "agent-codex-plan",
          provider: "codex",
          currentModeId: "auto",
          options: { plan_mode: true },
        },
        "agent-claude-default": {
          id: "agent-claude-default",
          provider: "claude",
          currentModeId: "default",
          options: {},
        },
      };

      const fakePaseo = {
        ...FULL_CATALOG_PASEO,
        hosts: { list: async () => ({ self: { serverId: "srv-local" } }) },
        agents: {
          ref: (id: string) => ({
            refresh: async () => (agents[id] ? { agent: agents[id] } : null),
          }),
        },
      };

      const tool = createSwitchAgentProviderTool({
        getConfig: () => config,
        usageCache: cache,
        switchProvider: async (params) => {
          switchedCalls.push(params as unknown as Record<string, unknown>);
        },
      });

      // 1. Explicit cross-engine alias: switching to claude with full-access -> bypassPermissions
      await tool.execute(
        {
          agentId: "agent-claude-unattended",
          provider: "claude",
          model: "claude-opus-5-5",
          modeId: "full-access",
          prompt: "continue",
        },
        writableCaller(fakePaseo),
      );
      expect(switchedCalls[0]?.modeId).toBe("bypassPermissions");

      // 2. Omitted modeId when switching Claude bypassPermissions -> Codex -> preserves unattended as full-access
      await tool.execute(
        {
          agentId: "agent-claude-unattended",
          provider: "codex-alt",
          model: "gpt-6.3-astra",
          prompt: "continue on codex",
        },
        writableCaller(fakePaseo),
      );
      expect(switchedCalls[1]?.modeId).toBe("full-access");

      // 3. Omitted modeId when switching Codex plan (auto + plan_mode: true) -> Claude -> preserves plan!
      await tool.execute(
        {
          agentId: "agent-codex-plan",
          provider: "claude",
          model: "claude-opus-5-5",
          prompt: "continue planning",
        },
        writableCaller(fakePaseo),
      );
      expect(switchedCalls[2]?.modeId).toBe("plan");

      // 4. Omitted modeId when switching Claude default -> Codex -> preserves interactive as auto (NEVER escalates!)
      await tool.execute(
        {
          agentId: "agent-claude-default",
          provider: "codex",
          model: "gpt-6.3-astra",
          prompt: "continue carefully",
        },
        writableCaller(fakePaseo),
      );
      expect(switchedCalls[3]?.modeId).toBe("auto");

      // 5. Omitted modeId when switching Claude plan -> Codex -> maps to auto + plan_mode: true
      agents["agent-claude-plan"] = {
        id: "agent-claude-plan",
        provider: "claude",
        currentModeId: "plan",
        options: {},
      };
      await tool.execute(
        {
          agentId: "agent-claude-plan",
          provider: "codex",
          model: "gpt-6.3-astra",
          prompt: "plan on codex",
        },
        writableCaller(fakePaseo),
      );
      expect(switchedCalls[4]?.modeId).toBe("auto");
      expect(switchedCalls[4]?.providerOptions).toEqual({
        plan_mode: true,
        service_tier: "default",
      });

      // 6. Omitted modeId when switching Claude plan -> Pi (no plan support) refuses instead of silently escalating
      await expect(
        tool.execute(
          {
            agentId: "agent-claude-plan",
            provider: "pi",
            model: "google-ai-ultra/gemini-4-neon",
            prompt: "should refuse",
          },
          writableCaller(fakePaseo),
        ),
      ).rejects.toThrow("安全保留");

      // 7. M2: Unreadable source snapshot MUST fail closed (never escalate or bypass credits guards!)
      await expect(
        tool.execute(
          {
            agentId: "missing-agent-unreadable",
            provider: "codex",
            model: "gpt-6.3-astra",
            prompt: "must not silently escalate",
          },
          writableCaller(fakePaseo),
        ),
      ).rejects.toThrow("无法读取源会话");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("an already exposed switch checks the live caller before a remote handoff", async () => {
    const caller = { id: "caller", metadata: {}, labels: { "workflow.access": "rw" } };
    const switched: string[] = [];
    const tool = createSwitchAgentProviderTool({
      executeRemoteSwitch: async (_, payload) => {
        switched.push(payload.agentId);
        return { ok: true, text: "Switched" };
      },
    });
    let live: object | null = caller;
    const paseo = {
      agents: { ref: (id: string) => ({ refresh: async () => id === caller.id ? { agent: live } : null }) },
      hosts: { list: async () => ({ self: { serverId: "local" } }) },
    };
    const invoke = (agent = caller) => tool.execute({
      agentId: "target", serverId: "peer", provider: "codex", model: "test", prompt: "Continue",
    }, { paseo, agent } as never);
    for (const metadata of [
      { "workflow.access": "readonly" }, { "workflow.access": "read-only" },
      { '"workflow.role"': '"reviewer"' }, { "workflow.cleanroom": true }, { '"workflow.cleanroom"': true },
    ]) {
      live = { ...caller, metadata };
      await expect(invoke()).rejects.toThrow("[SR:READONLY_CAPABILITY_BLOCK]");
    }
    live = null;
    await expect(invoke()).rejects.toThrow("[SR:READONLY_CAPABILITY_BLOCK]");
    live = caller;
    await expect(invoke({ ...caller, metadata: { "workflow.role": "judge" } })).rejects.toThrow("[SR:READONLY_CAPABILITY_BLOCK]");
    await expect(invoke({ ...caller, id: "" })).rejects.toThrow("[SR:READONLY_CAPABILITY_BLOCK]");
    expect(switched).toEqual([]);
    expect((await invoke()).structuredContent).toMatchObject({ ok: true });
    expect(switched).toEqual(["target"]);
  });

  test("switches use the target conversation's origin and respect opt-outs and later downgrades", async () => {
    const dispatch = { "paseo.schedule-id": "job" };
    for (const [labels, metadata, enabled, expected] of [
      [dispatch, {}, true, "full-access"],
      [{ ...dispatch, '"smart-router.keep-mode"': '"true"' }, {}, true, "auto"],
      [{ '"paseo.schedule-id"': "job" }, {}, true, "auto"],
      [{}, { "personal-assistants.delegated-bot-id": "bot" }, true, "full-access"],
      [{}, {}, true, "auto"],
      [dispatch, {}, false, "auto"],
      [dispatch, { "smart-router.keepMode": true }, true, "auto"],
      [dispatch, { "workflow.cleanroom": true }, true, "auto"],
      [dispatch, { [NATIVE_MODE_GUARD_METADATA_KEY]: {
        reason: "dispatched_unattended", toModeId: "bypassPermissions",
      } }, true, "auto"],
    ] as const) {
      for (const modeId of ["plan", undefined]) {
        const agent = { provider: "claude", currentModeId: "plan", labels, metadata: { ...metadata } };
        const tool = createSwitchAgentProviderTool({
          getConfig: () => parseSmartRouterConfig({ policy: { nativeUnattendedModeGuard: enabled } }),
          switchProvider: async ({ provider, modeId, providerOptions }) => {
            Object.assign(agent, { provider, currentModeId: modeId, options: providerOptions });
          },
        });
        const paseo = {
          hosts: { list: async () => ({ self: { serverId: "local" } }) },
          agents: { ref: () => ({
            refresh: async () => ({ agent }),
            setMetadata: async (patch) => Object.assign(agent.metadata, patch),
          }) },
        };
        await tool.execute({
          agentId: "target", provider: "codex", model: "test", modeId,
          providerOptions: { service_tier: "priority" }, prompt: "Continue",
        }, writableCaller(paseo, dispatch));
        expect(agent.currentModeId).toBe(expected);
        expect(agent.options.service_tier).toBe("priority");
        expect(agent.options.plan_mode === true).toBe(expected === "auto");
        if (expected === "full-access") {
          expect(agent.metadata[NATIVE_MODE_GUARD_METADATA_KEY]?.reason).toBe("dispatched_unattended");
        }
      }
    }
  });

  test("remote switches respect the target host policy, even when the caller has the opposite setting", async () => {
    for (const enabled of [true, false, undefined]) {
      const source = {
        provider: "codex", currentModeId: "full-access",
        labels: { "paseo.parent-agent-id": "parent" }, options: { plan_mode: true },
      };
      const remote = {
        agents: { ref: () => ({ refresh: async () => ({ agent: source }), setMetadata: async () => {} }) },
        dispose: async () => {},
      };
      const tool = createSwitchAgentProviderTool({
        getConfig: () => parseSmartRouterConfig({ policy: { nativeUnattendedModeGuard: !enabled } }),
        fetchRemoteHostHealth: async () => ({ disabledFamilies: [], nativeUnattendedModeGuard: enabled }),
        switchProvider: async ({ modeId }) => { source.currentModeId = modeId; },
      });
      const paseo = { hosts: { list: async () => ({ self: { serverId: "local" } }), client: async () => remote } };
      await tool.execute({ agentId: "target", serverId: "remote", provider: "claude", model: "test", prompt: "Continue" }, writableCaller(paseo));
      expect(source.currentModeId).toBe(enabled ? "bypassPermissions" : "plan");
    }
  });

  test("the remote family map determines Plan for custom slots with unrelated names", async () => {
    const agent = { provider: "claude", currentModeId: "plan", options: {} };
    const tool = createSwitchAgentProviderTool({
      fetchRemoteHostHealth: async () => ({
        disabledFamilies: [], nativeUnattendedModeGuard: true, providerFamilies: { work: "codex" },
      }),
      switchProvider: async ({ modeId, providerOptions }) => {
        Object.assign(agent, { currentModeId: modeId, options: providerOptions });
      },
    });
    const remote = {
      agents: { ref: () => ({ refresh: async () => ({ agent }) }) },
      dispose: async () => {},
    };
    const paseo = { hosts: { list: async () => ({ self: { serverId: "local" } }), client: async () => remote } };
    await tool.execute({ agentId: "target", serverId: "remote", provider: "work", model: "test",
      modeId: "plan", prompt: "Continue" }, writableCaller(paseo));
    expect(agent).toMatchObject({ currentModeId: "auto", options: { plan_mode: true } });
  });

  test("disabledFamilies host policy still rejects direct sessions before native mode guard runs", async () => {
    const dir = await mkdtemp(join(tmpdir(), "smart-router-guard-disabled-"));
    try {
      const cache = new SmartRouterUsageCache({
        statePath: join(dir, "state.json"),
        readProviderMetaResult: async () => ({ readError: false, meta: EXTENDED_META }),
      });
      const log = new DecisionLogStore(join(dir, "decisions.json"));
      const config = parseSmartRouterConfig({
        policy: { nativeUnattendedModeGuard: true },
        cluster: { disabledFamilies: ["claude"] },
      });

      await expect(
        handleAgentCreateBefore(
          {
            request: {
              config: { provider: "claude" as never, cwd: "/tmp/proj", model: "claude-opus-5-5" },
              workspaceId: "ws-1",
            },
          },
          { paseo: FULL_CATALOG_PASEO as never, getConfig: () => config, usageCache: cache, decisionLog: log, now: () => NOW },
        ),
      ).rejects.toThrow("已禁用 claude 引擎族");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
describe("late dispatch during the first turn", () => {
  function dispatch(provider = "better-paseo-antigravity", modeId = "plan", target = "full-access") {
    const config = parseSmartRouterConfig({ policy: { nativeUnattendedModeGuard: true } });
    const agent = {
      id: "review", provider, currentModeId: modeId, background: false,
      availableModes: [{ id: modeId }, { id: target, isUnattended: true }],
      labels: { "paseo.parent-agent-id": "parent" } as Record<string, string>,
      metadata: {} as Record<string, unknown>,
      options: { plan_mode: provider === "codex" },
      activeTurn: { turnId: "first" } as { turnId: string } | null,
      pendingPermissions: [] as { id: string; kind: string; name: string }[],
    };
    const allowed: string[] = [];
    const handle = {
      refresh: async () => ({ agent: structuredClone(agent) }),
      setMetadata: async (patch: Record<string, unknown>) => { Object.assign(agent.metadata, patch); },
      setOptions: async (patch: Record<string, unknown>) => {
        if (agent.activeTurn) throw new Error("options locked");
        Object.assign(agent.options, patch);
      },
      respondToPermission: async ({ requestId, response }: { requestId: string; response: { behavior: string } }) => {
        if (response.behavior === "allow") allowed.push(requestId);
        agent.pendingPermissions = agent.pendingPermissions.filter(p => p.id !== requestId);
      },
    };
    const paseo = { agents: {
      ref: () => handle,
      list: async () => ({ entries: [{ agent: structuredClone(agent) }] }),
    } } as never;
    let now = NOW;
    const deps = {
      getConfig: () => config, now: () => now,
      setAgentMode: async ({ modeId }: { modeId: string }): Promise<{ notice: { type: string; message: string } | null }> => {
        if (agent.activeTurn) throw new Error(provider === "better-paseo-antigravity"
          ? "Finish or stop the current turn before switching to or from Full access." : "busy");
        agent.currentModeId = modeId;
        return { notice: null };
      },
    };
    const guard = new NativeModeGuardCoordinator(deps);
    const hook = () => ({
      id: agent.id, provider, metadata: structuredClone(agent.metadata), background: false,
      parentAgentId: agent.labels["paseo.parent-agent-id"] ?? null,
    });
    const open = () => guard.onOpenBefore({
      agentId: agent.id, provider, purpose: "interactive", reason: "create",
      metadata: agent.metadata, labels: agent.labels,
    });
    const create = () => guard.onCreateAfter(hook() as never, paseo);
    const queue = (id: string, kind = "tool") => {
      const request = { id, kind, name: "run_command" };
      agent.pendingPermissions.push(request);
      return request;
    };
    const notify = async (request: ReturnType<typeof queue>, owner = guard, signal?: AbortSignal) => {
      const decision = await owner.onPermissionBefore({ agent: hook(), request } as never, paseo, signal);
      if (decision?.type === "allow" && !allowed.includes(request.id)) {
        allowed.push(request.id);
        agent.pendingPermissions = agent.pendingPermissions.filter((p) => p.id !== request.id);
      }
      return decision;
    };
    const finish = async (owner = guard) => {
      agent.activeTurn = null;
      await owner.onTurnAfter(agent.id, "first");
    };
    return { agent, deps, config, guard, handle, paseo, open, create, queue, notify, finish, allowed,
      advance: () => { now += 45 * 60_000; } };
  }

  test("virtual auto defaults yield to read-only labels at open or refresh even with upgrades disabled", async () => {
    const dir = await mkdtemp(join(tmpdir(), "router-late-label-"));
    const usageCache = new SmartRouterUsageCache({
      statePath: join(dir, "state.json"), now: () => NOW,
      readProviderMetaResult: async () => ({ readError: false, meta: [] }),
      readDisabledProviders: async () => new Set(),
      probeUsage: async () => [{
        sourceId: "codex", status: "available", planLabel: "Plus", balances: [],
        windows: [{ id: "weekly", label: "Weekly", usedPct: 20, remainingPct: 80, resetsAt: null }],
      }],
    });
    const decisionLog = new DecisionLogStore(join(dir, "decisions.json"));
    try {
      for (const [enabled, scheduledLaunch, modeId, readOnly, expected] of [
        [false, false, undefined, true, "auto"],
        [false, true, "auto", true, "auto"],
        [false, false, "auto", "refresh", "auto"],
        [true, false, "auto", true, "auto"],
        [true, true, undefined, true, "auto"],
        [false, false, undefined, false, "full-access"],
        [true, false, "full-access", true, "full-access"],
      ] as const) {
        const d = dispatch("codex", "auto");
        d.agent.activeTurn = null;
        d.agent.options.plan_mode = false;
        d.config.policy.nativeUnattendedModeGuard = enabled;
        const config = parseSmartRouterConfig({ policy: d.config.policy, routes: [{
          id: "bug", name: "Bug", strategy: "expiring",
          candidates: [{ provider: "codex", model: "gpt-6.3-astra", modeId: "full-access", tier: "primary" }],
        }] });
        const created = await handleAgentCreateBefore({
          request: { config: { provider: "smart-router", model: "bug", cwd: dir, modeId }, workspaceId: "work" },
        }, { paseo: FULL_CATALOG_PASEO as never, getConfig: () => config, usageCache, decisionLog, now: () => NOW, scheduledLaunch });
        expect(created?.config.provider).toBe(d.agent.provider);
        d.agent.currentModeId = created!.config.modeId!;
        if (scheduledLaunch && enabled) expect(d.agent.currentModeId).toBe("auto");
        d.agent.metadata = { ...created!.metadata };
        d.agent.labels = readOnly === true ? { "workflow.access": "ro" } : {};
        if (scheduledLaunch) d.agent.labels["paseo.schedule-id"] = "job";
        d.open();
        if (scheduledLaunch) d.guard.onOpenBefore({
          agentId: d.agent.id, provider: d.agent.provider, purpose: "interactive", reason: "refresh",
          metadata: d.agent.metadata, labels: d.agent.labels,
        });
        if (readOnly === "refresh") d.agent.labels["workflow.role"] = "judge";
        if (!modeId) d.agent.availableModes = [];
        await d.create();
        expect(d.agent.currentModeId).toBe(expected);
        expect(d.allowed).toEqual([]);
        d.guard.dispose();
      }
    } finally {
      await decisionLog.list();
      usageCache.dispose();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("an unlinked launch gets its deferred default back without approving tools or overriding Plan", async () => {
    for (const plan of [false, true]) {
      const d = dispatch("codex", "auto");
      d.agent.activeTurn = null;
      d.agent.labels = {};
      d.agent.options.plan_mode = plan;
      d.agent.metadata["smart-router.deferredDefaultMode"] = "auto";
      d.open();
      await d.create();
      expect(d.agent.currentModeId).toBe(plan ? "auto" : "full-access");
      expect(d.agent.metadata["smart-router.deferredDefaultMode"]).toBeNull();
      expect(d.allowed).toEqual([]);
    }
  });

  test("late restrictions prevent deferred upgrades, permission approvals and recovery", async () => {
    const top = dispatch("codex", "auto");
    top.agent.labels = {};
    top.agent.activeTurn = null;
    top.agent.options.plan_mode = false;
    top.agent.metadata["smart-router.deferredDefaultMode"] = "auto";
    top.open();
    top.agent.metadata["workflow.cleanroom"] = true;
    await top.create();
    expect(top.agent.currentModeId).toBe("auto");
    top.guard.dispose();

    const child = dispatch();
    child.open();
    await child.create();
    await child.notify(child.queue("before"));
    child.agent.labels['"workflow.role"'] = '"judge"';
    await child.notify(child.queue("after"));
    child.guard.dispose();
    const recovered = new NativeModeGuardCoordinator(child.deps);
    try {
      await recovered.recover(child.paseo);
      await child.finish(recovered);
      expect(child.allowed).toEqual(["before"]);
      expect(child.agent.currentModeId).toBe("plan");
    } finally { recovered.dispose(); }
  });

  test("the first dispatch controls late promotion and pending approvals", async () => {
    for (const [text, readOnly] of [
      ["Independent verifier. Do NOT edit. Check the diff.", true],
      ["只读验证，禁止修改文件。", true],
      ["Work in read-only mode. Report findings.", true],
      ["全程使用只读模式。请返回分析结果。", true],
      ["Implement read-only mode for this editor.", false],
      ["为编辑器实现只读模式。", false],
      ["Implement the fix. Do not edit unrelated files.", false],
    ] as const) {
      const d = dispatch("codex", "auto");
      d.open();
      d.guard.onTurnBefore(d.agent.id, "first");
      const request = d.queue("pending");
      await d.guard.onChildPrompt({ ...d.agent, parentAgentId: "parent" } as never, d.paseo, text);
      await d.notify(request);
      await d.finish();
      expect(d.agent.currentModeId).toBe(readOnly ? "auto" : "full-access");
      expect(d.agent.options.plan_mode).toBe(readOnly);
      expect(d.allowed).toEqual(readOnly ? [] : ["pending"]);
      expect(d.agent.metadata[NATIVE_MODE_GUARD_OPT_OUT_METADATA_KEY] === true).toBe(readOnly);
    }
  });

  test("a missing parent at create.before, locked Full access and immediate run_command burst", async () => {
    const d = dispatch();
    const dir = await mkdtemp(join(tmpdir(), "router-first-turn-"));
    try {
      const config = { provider: d.agent.provider, cwd: ".", modeId: "plan" };
      const before = await handleAgentCreateBefore({ request: { config, workspaceId: "ws", metadata: {} } }, {
        paseo: FULL_CATALOG_PASEO as never, getConfig: d.deps.getConfig,
        usageCache: new SmartRouterUsageCache({
          statePath: join(dir, "state.json"),
          readProviderMetaResult: async () => ({ readError: false, meta: [] }),
        }),
        decisionLog: new DecisionLogStore(join(dir, "decisions.json")), now: d.deps.now,
      });
      expect((before?.config ?? config).modeId).toBe("plan");
      d.open();
      d.guard.onTurnBefore(d.agent.id, "first");
      d.queue("queued");
      d.queue("ask", "question");
      await d.create();
      expect(d.allowed).toEqual(["queued"]);
      expect(d.agent.metadata[NATIVE_MODE_GUARD_METADATA_KEY]).toBeUndefined();
      await Promise.all(["one", "two", "three"].map(id => d.notify(d.queue(id))));
      d.advance();
      await d.notify(d.queue("late"));
      expect(d.allowed.sort()).toEqual(["late", "one", "queued", "three", "two"]);
      expect(d.agent.pendingPermissions.map(p => p.id)).toEqual(["ask"]);
      d.agent.pendingPermissions = [];
      await d.finish();
      expect(d.agent.currentModeId).toBe("full-access");
      expect(d.agent.metadata[NATIVE_MODE_GUARD_METADATA_KEY]).toMatchObject({
        fromModeId: "plan", toModeId: "full-access", reason: "dispatched_unattended",
      });
      d.agent.activeTurn = { turnId: "second" };
      await d.notify(d.queue("next"));
      expect(d.allowed).not.toContain("next");
    } finally {
      d.guard.dispose();
      await rm(dir, { recursive: true, force: true });
    }
  });

  for (const [provider, mode, target] of [
    ["claude", "default", "bypassPermissions"], ["codex", "auto", "full-access"],
    ["omp", "ask", "full"], ["custom-slot", "ask", "unattended"],
  ]) {
    test(provider + " scheduled dispatch covers non-question requests and retries both settings", async () => {
      const d = dispatch(provider, mode, target);
      d.agent.labels = { "paseo.schedule-id": "schedule" };
      d.open();
      d.queue("before", "other");
      await d.create();
      for (const kind of ["tool", "mode", "plan", "question"]) await d.notify(d.queue(kind, kind));
      await d.notify({ id: "question", kind: "tool", name: "run_command" });
      expect(d.allowed).toEqual(["before", "tool", "mode", "plan"]);
      d.agent.pendingPermissions = [];
      await d.finish();
      expect(d.agent.currentModeId).toBe(target);
      expect(d.agent.options.plan_mode).toBe(false);
      d.guard.dispose();
    });
  }

  test("first-turn permissions survive mode publication before the confirmation snapshot", async () => {
    const d = dispatch();
    const published = Promise.withResolvers<void>();
    d.deps.setAgentMode = async ({ modeId }) => {
      d.agent.currentModeId = modeId;
      published.resolve();
      return { notice: { type: "deferred", message: "Applies next turn" } };
    };
    try {
      d.open();
      d.queue("early");
      const creating = d.create();
      await published.promise;
      await creating;
      await d.notify(d.queue("late"));
      d.guard.dispose();
      const recovered = new NativeModeGuardCoordinator(d.deps);
      try {
        d.queue("same-turn");
        await recovered.recover(d.paseo);
        await d.finish(recovered);
        d.agent.activeTurn = { turnId: "second" };
        await d.notify(d.queue("new-turn"), recovered);
        expect(d.allowed).toEqual(["early", "late", "same-turn"]);
      } finally { recovered.dispose(); }
    } finally { d.guard.dispose(); }
  });

  test.each([false, true])("a lagging plan exit can converge to acceptEdits after reload=%s", async reload => {
    const d = dispatch("claude", "plan", "bypassPermissions");
    try {
      d.open();
      d.queue("exit", "plan").name = "ExitPlanMode";
      await d.create();
      const guard = reload ? new NativeModeGuardCoordinator(d.deps) : d.guard;
      try {
        if (reload) {
          d.guard.dispose();
          await guard.recover(d.paseo);
        }
        d.agent.currentModeId = "acceptEdits";
        await d.notify(d.queue("tool"), guard);
        d.agent.currentModeId = "plan";
        await d.notify(d.queue("downgraded"), guard);
        expect(d.allowed).toEqual(["exit", "tool"]);
      } finally { guard.dispose(); }
    } finally { d.guard.dispose(); }
  });

  test("Claude ExitPlanMode uses the bypass resume action or follows its own acceptEdits change", async () => {
    for (const immediate of [false, true]) {
      const d = dispatch("claude", "plan", "bypassPermissions");
      if (immediate) d.deps.setAgentMode = async ({ modeId }) => {
        d.agent.currentModeId = modeId;
        return { notice: null };
      };
      const reply = d.handle.respondToPermission;
      d.handle.respondToPermission = async params => {
        const response = params.response as { selectedActionId?: string };
        if (params.requestId === "exit" &&
            !(immediate && response.selectedActionId === "implement_resume")) {
          d.agent.currentModeId = "acceptEdits";
        }
        await reply(params);
      };
      d.open();
      const exit = d.queue("exit", "plan");
      exit.name = "ExitPlanMode";
      await d.create();
      expect(d.allowed).toEqual(["exit"]);
      expect(d.agent.currentModeId).toBe(immediate ? "bypassPermissions" : "acceptEdits");
      if (!immediate) {
        await d.notify(d.queue("after-exit"));
        expect(d.allowed).toContain("after-exit");
      }
      await d.finish();
      expect(d.agent.currentModeId).toBe("bypassPermissions");
      d.guard.dispose();
    }
  });

  test("a Claude bypass switch leaves explicit policy asks to the user, including after reload", async () => {
    const d = dispatch("claude-custom", "default", "bypassPermissions");
    d.deps.setAgentMode = async ({ modeId }) => {
      d.agent.currentModeId = modeId;
      return { notice: null };
    };
    d.open();
    await d.create();
    await d.notify(d.queue("permissions.ask"));
    d.guard.dispose();
    const next = new NativeModeGuardCoordinator(d.deps);
    await next.recover(d.paseo);
    await d.notify(d.queue("PreToolUse"), next);
    expect(d.allowed).toEqual([]);
    await d.finish(next);
    next.dispose();
  });

  test("a next-turn notice arms Codex before the active turn is visible", async () => {
    const d = dispatch("codex-custom", "auto");
    d.agent.activeTurn = null;
    d.deps.setAgentMode = async ({ modeId }) => {
      d.agent.currentModeId = modeId;
      return { notice: { type: "warning", message: "Permission mode applies next turn" } };
    };
    d.open();
    await d.create();
    d.guard.onTurnBefore(d.agent.id, "first");
    d.agent.activeTurn = { turnId: "first" };
    await d.notify(d.queue("late-start"));
    expect(d.allowed).toEqual(["late-start"]);
    await d.finish();
    d.guard.dispose();
  });

  test("Codex end-of-turn plan approval waits for idle settings and cannot spill into another turn", async () => {
    for (const edge of ["first", "later", "revoked", "wrong-source", "question"]) {
      const d = dispatch("codex", "auto");
      d.open();
      await d.create();
      const plan = d.queue("end-plan", edge === "question" ? "question" : "plan");
      plan.name = "CodexPlanApproval";
      Object.assign(plan, { metadata: { source: edge === "wrong-source" ? "other" : "codex_plan_approval" } });
      const reply = d.handle.respondToPermission;
      d.handle.respondToPermission = async params => {
        if (d.agent.activeTurn || d.agent.currentModeId !== "full-access" || d.agent.options.plan_mode) {
          throw new Error("implementation would start under the wrong policy");
        }
        await reply(params);
      };
      const answering = d.notify(plan);
      if (edge === "later") {
        d.guard.onTurnBefore(d.agent.id, "second");
        d.agent.activeTurn = { turnId: "second" };
      }
      if (edge === "revoked") d.agent.metadata["smart-router.keepMode"] = true;
      d.queue("ordinary");
      await d.finish();
      await answering;
      expect(d.allowed).toEqual(edge === "first" ? ["end-plan"] : []);
      d.guard.dispose();
    }
  });

  test("a Codex plan can finish during checkpoint recovery without authorizing a later plan", async () => {
    for (const id of ["first", "other"]) {
      const d = dispatch("codex", "auto");
      d.open();
      await d.create();
      d.guard.dispose();
      const next = new NativeModeGuardCoordinator(d.deps);
      const read = d.handle.refresh;
      let release!: () => void;
      const waiting = new Promise<void>(resolve => { release = resolve; });
      d.handle.refresh = async () => {
        const snapshot = await read();
        await waiting;
        return snapshot;
      };
      const scan = next.recover(d.paseo);
      await Bun.sleep(0);
      const plan = d.queue("plan", "plan");
      plan.name = "CodexPlanApproval";
      Object.assign(plan, { metadata: { source: "codex_plan_approval" } });
      const event = d.notify(plan, next);
      d.agent.activeTurn = null;
      await next.onTurnAfter(d.agent.id, id);
      release();
      await Promise.all([scan, event]);
      expect(d.allowed).toEqual(id === "first" ? ["plan"] : []);
      next.dispose();
    }
  });

  test("recovery retires orphaned checkpoints on Opt-out, provider change and archive", async () => {
    for (const reason of ["opt-out", "provider", "archive", "malformed"]) {
      const d = dispatch();
      d.open();
      await d.create();
      d.guard.dispose();
      if (reason === "opt-out") d.agent.metadata["smart-router.keepMode"] = true;
      if (reason === "provider") d.agent.provider = "claude";
      if (reason === "archive") Object.assign(d.agent, { archivedAt: new Date().toISOString() });
      if (reason === "malformed") d.agent.metadata["smart-router.pendingNativeMode"] = { invalid: true };
      d.queue("stale");
      const next = new NativeModeGuardCoordinator(d.deps);
      await next.recover(d.paseo);
      expect(d.agent.metadata["smart-router.pendingNativeMode"]).toBeNull();
      expect(d.allowed).toEqual([]);
      next.dispose();
    }
  });

  test("a delayed rejection cannot block the sweep, double-answer or miss the idle edge", async () => {
    const d = dispatch();
    let release!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    const original = d.deps.setAgentMode;
    d.deps.setAgentMode = async args => {
      if (!d.agent.activeTurn) return original(args);
      await wait;
      throw new Error("busy");
    };
    d.open();
    const first = d.queue("queued");
    const starting = d.create();
    await Bun.sleep(0);
    expect(d.allowed).toEqual(["queued"]);
    const next = d.queue("live");
    await Promise.all([d.notify(first), d.notify(next), d.notify(next)]);
    expect(d.allowed).toEqual(["queued", "live"]);
    const ended = d.finish();
    release();
    await Promise.all([starting, ended]);
    expect(d.agent.currentModeId).toBe("full-access");
    d.guard.dispose();
  });

  test("manual Plan and Default, keepMode and helpers never get permission or idle upgrades", async () => {
    for (const kind of ["plan", "default", "metadata", "label", "helper"]) {
      const d = dispatch("better-paseo-antigravity", kind === "default" ? "default" : "plan");
      if (kind === "plan" || kind === "default") d.agent.labels = {};
      if (kind === "metadata") d.agent.metadata["smart-router.keepMode"] = true;
      if (kind === "label") d.agent.labels["smart-router.keep-mode"] = "true";
      if (kind === "helper") d.agent.metadata["personal-assistants.event-run"] = true;
      d.open();
      await d.create();
      await d.notify(d.queue(kind));
      await d.finish();
      expect(d.allowed).toEqual([]);
      expect(d.agent.currentModeId).toBe(kind === "default" ? "default" : "plan");
      d.guard.dispose();
    }
  });

  test("revocation, detach, changed provider, downgrade and close disarm a failed switch", async () => {
    for (const change of ["opt-out", "policy", "detach", "provider", "manual", "close"]) {
      const d = dispatch();
      d.open();
      await d.create();
      await d.notify(d.queue("before"));
      if (change === "opt-out") d.agent.metadata["smart-router.keepMode"] = true;
      if (change === "policy") d.config.policy.nativeUnattendedModeGuard = false;
      if (change === "detach") d.agent.labels = {};
      if (change === "provider") d.agent.provider = "claude";
      if (change === "manual") d.agent.currentModeId = "default";
      if (change === "close") d.guard.onAgentEnded(d.agent.id);
      await d.notify(d.queue("after"));
      await d.finish();
      expect(d.allowed).toEqual(["before"]);
      expect(d.agent.currentModeId).toBe(change === "manual" ? "default" : "plan");
      d.guard.dispose();
    }
  });

  test("a transient idle refusal retries, while archive cancels the retry", async () => {
    for (const archive of [false, true]) {
      const d = dispatch();
      jest.useFakeTimers();
      try {
        d.open();
        await d.create();
        const change = d.deps.setAgentMode;
        let attempts = 0;
        d.deps.setAgentMode = async args => {
          if (!attempts++) throw new Error("provider still settling");
          return change(args);
        };
        await d.finish();
        if (archive) d.guard.onAgentEnded(d.agent.id);
        await jest.advanceTimersByTimeAsync(49);
        expect(attempts).toBe(1);
        await jest.advanceTimersByTimeAsync(1);
        expect(d.agent.currentModeId).toBe(archive ? "plan" : "full-access");
        await jest.advanceTimersByTimeAsync(10_000);
        expect(attempts).toBe(archive ? 1 : 2);
      } finally {
        d.guard.dispose();
        jest.useRealTimers();
      }
    }
  });

  test("a persistent idle refusal exhausts the retry schedule and leaves Plan intact", async () => {
    const d = dispatch();
    jest.useFakeTimers();
    try {
      d.open();
      await d.create();
      let attempts = 0;
      d.deps.setAgentMode = async () => {
        attempts++;
        throw new Error("provider unavailable");
      };
      await d.finish();
      await jest.advanceTimersByTimeAsync(50 + 250 + 1_000 + 4_000);
      expect(attempts).toBe(5);
      await jest.advanceTimersByTimeAsync(60_000);
      expect(attempts).toBe(5);
      expect(d.agent.currentModeId).toBe("plan");
    } finally {
      d.guard.dispose();
      jest.useRealTimers();
    }
  });

  test("a permission arriving before the first read finishes is not blocked on the mode call", async () => {
    const d = dispatch();
    const snapshot = Promise.withResolvers<void>();
    const permission = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const original = d.deps.setAgentMode;
    let started = false;
    d.deps.setAgentMode = async args => {
      started = true;
      await release.promise;
      return original(args);
    };
    const read = d.handle.refresh;
    d.handle.refresh = async () => {
      const result = await read();
      await snapshot.promise;
      return result;
    };
    const respond = d.handle.respondToPermission;
    d.handle.respondToPermission = async request => {
      await respond(request);
      permission.resolve();
    };
    d.open();
    const starting = d.create();
    await d.notify(d.queue("between"));
    expect(started).toBe(false);
    expect(d.allowed).toEqual([]);
    snapshot.resolve();
    await permission.promise;
    expect(started).toBe(true);
    expect(d.allowed).toEqual(["between"]);
    release.resolve();
    await starting;
    await d.finish();
    expect(d.agent.currentModeId).toBe("full-access");
    d.guard.dispose();
  });

  test("a just-reloaded permission can recover before the directory scan without blocking permission.before", async () => {
    const d = dispatch();
    d.open();
    await d.create();
    d.guard.dispose();
    const next = new NativeModeGuardCoordinator(d.deps);
    // Blocking permission hook returns passthrough immediately and kicks off detached restore.
    expect(await d.notify(d.queue("before-scan"), next)).toEqual({ type: "passthrough" });
    const deadline = Date.now() + 1_000;
    while (!d.allowed.includes("before-scan") && Date.now() < deadline) await Bun.sleep(5);
    expect(d.allowed).toEqual(["before-scan"]);
    await d.finish(next);
    expect(d.agent.currentModeId).toBe("full-access");
    next.dispose();
  });

  test("a permission or idle edge during the restart read survives the stale snapshot", async () => {
    for (const edge of ["permission", "idle"]) {
      const d = dispatch();
      d.open();
      await d.create();
      d.guard.dispose();
      const next = new NativeModeGuardCoordinator(d.deps);
      const read = d.handle.refresh;
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      d.handle.refresh = async () => {
        const snapshot = await read();
        await gate;
        return snapshot;
      };
      const scan = next.recover(d.paseo);
      await Bun.sleep(0);
      const during = edge === "permission" ? d.notify(d.queue("during"), next) : d.finish(next);
      release();
      await Promise.all([scan, during]);
      if (edge === "permission") {
        expect(d.allowed).toEqual(["during"]);
        await d.finish(next);
      }
      expect(d.agent.currentModeId).toBe("full-access");
      next.dispose();
    }
  });

  test("pre-broadcast permission.before allows authoritative tool requests before pendingPermissions exists, rejects mismatched pending questions, and honors hook signal timeout", async () => {
    const d = dispatch();
    d.open();
    await d.create();
    // Pre-broadcast tool request (not yet in pendingPermissions) returns allow directly.
    const preBroadcast = { id: "pre-tool", kind: "tool", name: "run_command" };
    expect(await d.notify(preBroadcast)).toEqual({ type: "allow" });
    // Spoofed hook payload whose id is already pending as a question fails closed.
    const mismatched = { ...d.queue("late-question", "question"), kind: "tool" };
    expect(await d.notify(mismatched)).toEqual({ type: "passthrough" });
    // Aborted/timed-out hook signal returns passthrough without late approval.
    const ac = new AbortController();
    ac.abort();
    expect(await d.notify({ id: "aborted-tool", kind: "tool", name: "run_command" }, d.guard, ac.signal)).toEqual({
      type: "passthrough",
    });
    expect(d.allowed).toEqual(["pre-tool"]);
    await d.finish();
    d.guard.dispose();
  });

  test("a turn ending during a permission refresh fences the stale result", async () => {
    const d = dispatch();
    d.open();
    await d.create();
    const reply = d.notify(d.queue("stale"));
    await d.finish();
    await reply;
    expect(d.allowed).toEqual([]);
    d.guard.dispose();
  });

  test("reload resumes only the recorded turn and completes the deferred change", async () => {
    for (const turn of ["first", "other", null]) {
      const d = dispatch();
      d.open();
      await d.create();
      d.guard.dispose();
      d.agent.activeTurn = turn ? { turnId: turn } : null;
      if (turn) d.queue("while-reloading");
      const next = new NativeModeGuardCoordinator(d.deps);
      await next.recover(d.paseo);
      expect(d.allowed).toEqual(turn === "first" ? ["while-reloading"] : []);
      if (turn === "first") await d.finish(next);
      if (turn !== "other") expect(d.agent.currentModeId).toBe("full-access");
      next.dispose();
    }
  });

  test("delayed Claude ExitPlanMode published after hook passthrough is answered cleanly on agent_permission_request", async () => {
    const d = dispatch("claude", "plan", "bypassPermissions");
    d.open();
    await d.create();
    // Pre-broadcast hook returns passthrough without publishing yet (simulating another slow plugin).
    const req = { id: "exit-plan-delayed", kind: "plan", name: "ExitPlanMode" };
    expect(await d.notify(req)).toEqual({ type: "passthrough" });
    // Even after the initial short retry window (>450ms), event-driven onPermissionSurfaced answers it.
    await Bun.sleep(460);
    expect(d.allowed).toEqual([]);
    d.agent.pendingPermissions.push(req);
    d.guard.onPermissionSurfaced(d.agent.id, req.id, d.paseo);
    await Bun.sleep(20);
    expect(d.allowed).toEqual(["exit-plan-delayed"]);
    await d.finish();
    d.guard.dispose();
  });

  test("F2: onChildPrompt honors additive workflow.access=ro and refuses to let workflow.access=rw weaken read-only text", async () => {
    const config = parseSmartRouterConfig({ policy: { nativeUnattendedModeGuard: true } });

    const runCase = async (labels: Record<string, string>, prompt: string) => {
      const metadata: Record<string, unknown> = {};
      let upgraded = false;
      const guard = new NativeModeGuardCoordinator({
        getConfig: () => config,
        setAgentMode: async () => {
          upgraded = true;
          return { accepted: true, notice: null };
        },
      });
      const agent = {
        id: "child-f2",
        provider: "codex",
        title: "Child task",
        parentAgentId: "parent-1",
        currentModeId: "auto-review",
        availableModes: [
          { id: "auto-review", isUnattended: false },
          { id: "full-access", isUnattended: true },
        ],
        labels: { "paseo.parent-agent-id": "parent-1", ...labels },
        metadata,
        options: {},
      };
      const paseo = {
        agents: {
          ref: () => ({
            refresh: async () => ({ agent }),
            setMetadata: async (patch: Record<string, unknown>) => {
              Object.assign(metadata, patch);
            },
            setOptions: async () => {},
          }),
        },
      } as never;
      guard.onOpenBefore({
        agentId: agent.id,
        provider: agent.provider,
        reason: "create",
        purpose: "interactive",
        labels: agent.labels,
        metadata,
      });
      await guard.onChildPrompt(agent as never, paseo, prompt);
      guard.dispose();
      return { upgraded, optOut: metadata[NATIVE_MODE_GUARD_OPT_OUT_METADATA_KEY] === true };
    };

    // workflow.access=ro on neutral prompt MUST opt out and never upgrade.
    expect(await runCase({ "workflow.access": "ro" }, "Inspect these files")).toEqual({
      upgraded: false,
      optOut: true,
    });
    // workflow.access=rw on read-only text MUST STILL opt out and never upgrade.
    expect(await runCase({ "workflow.access": "rw" }, "Read-only review of this diff")).toEqual({
      upgraded: false,
      optOut: true,
    });
    // workflow.access=rw on a normal edit prompt upgrades normally.
    expect(await runCase({ "workflow.access": "rw" }, "Implement the new feature")).toEqual({
      upgraded: true,
      optOut: false,
    });

    // Even a temporary upgrade before the first authoritative snapshot grants write access.
    const lateMeta: Record<string, unknown> = {};
    const appliedModes: string[] = [];
    const lateGuard = new NativeModeGuardCoordinator({
      getConfig: () => config,
      setAgentMode: async ({ modeId }) => {
        appliedModes.push(modeId);
        return { accepted: true, notice: null };
      },
    });
    const lateAgent = {
      id: "child-f2-late",
      provider: "antigravity",
      title: "Child task",
      parentAgentId: "parent-1",
      currentModeId: "default",
      availableModes: [
        { id: "default", isUnattended: false },
        { id: "full-access", isUnattended: true },
      ],
      labels: { "paseo.parent-agent-id": "parent-1", "workflow.access": "ro" },
      metadata: lateMeta,
      options: {},
    };
    const latePaseo = {
      agents: {
        ref: () => ({
          refresh: async () => ({ agent: lateAgent }),
          setMetadata: async (patch: Record<string, unknown>) => {
            Object.assign(lateMeta, patch);
          },
          setOptions: async () => {},
        }),
      },
    } as never;
    lateGuard.onOpenBefore({
      agentId: lateAgent.id,
      provider: lateAgent.provider,
      reason: "create",
      purpose: "interactive",
      labels: { "paseo.parent-agent-id": "parent-1" },
      metadata: lateMeta,
    });
    await lateGuard.onCreateAfter({ ...lateAgent, labels: undefined } as never, latePaseo);
    lateGuard.dispose();
    expect(appliedModes).toEqual([]);
    expect(lateMeta[NATIVE_MODE_GUARD_OPT_OUT_METADATA_KEY]).toBe(true);
  });
});
