import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveSafeFailoverMode } from "../shared/mode-mapping";
import {
  SMART_ROUTER_DRAFT_OVERRIDE_METADATA_KEY,
  SMART_ROUTER_ROUTE_METADATA_KEY,
  isDraftOverrideEligibleStatus,
  parseRouteProvenance,
} from "../shared/route-metadata";
import { parseSmartRouterConfig } from "../shared/settings";
import type { NormalizedUsageReport } from "../shared/usage-types";
import { DecisionLogStore } from "./decision-log";
import { buildRouterPreview, handleAgentCreateBefore } from "./route-hook";
import { SmartRouterUsageCache } from "./usage-cache";

const NOW = Date.parse("2026-12-14T12:00:00Z");

describe("handleAgentCreateBefore", () => {
  test("ignores non-smart-router providers without modification", async () => {
    const dir = await mkdtemp(join(tmpdir(), "smart-router-hook-"));
    try {
      const cache = new SmartRouterUsageCache({ statePath: join(dir, "state.json") });
      const log = new DecisionLogStore(join(dir, "decisions.json"));
      const res = await handleAgentCreateBefore(
        {
          request: {
            config: {
              provider: "claude" as never,
              cwd: "/tmp/proj",
              model: "claude-opus-5-5",
            },
            workspaceId: "ws-1",
          },
        },
        {
          paseo: {} as never,
          getConfig: () => parseSmartRouterConfig({}),
          usageCache: cache,
          decisionLog: log,
          now: () => NOW,
        },
      );
      expect(res).toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("rewrites virtual smart-router session into native Codex with dynamic service_tier and preserves systemPrompt", async () => {
    const dir = await mkdtemp(join(tmpdir(), "smart-router-hook-"));
    try {
      const reports: NormalizedUsageReport[] = [
        {
          sourceId: "codex",
          status: "available",
          planLabel: "prolite",
          windows: [
            {
              id: "weekly",
              label: "Weekly",
              usedPct: 92,
              remainingPct: 8,
              resetsAt: new Date(NOW + 126 * 3_600_000).toISOString(),
              durationSeconds: 604800,
            },
          ],
          balances: [],
        },
      ];
      const cache = new SmartRouterUsageCache({
        statePath: join(dir, "state.json"),
        now: () => NOW,
        probeUsage: async () => reports,
        readDisabledProviders: async () => new Set<string>(),
        readProviderMetaResult: async () => ({ readError: false, meta: [] }),
      });
      const log = new DecisionLogStore(join(dir, "decisions.json"));
      const config = parseSmartRouterConfig({
        routes: [
          {
            id: "bug",
            name: "Bug",
            strategy: "expiring",
            candidates: [
              {
                provider: "codex",
                model: "gpt-6.3-astra",
                modeId: "full-access",
                thinkingOptionId: "max",
                tier: "primary",
              },
            ],
          },
        ],
      });

      const fakePaseo = {
        providers: {
          snapshot: async () => ({
            providers: [{ provider: "codex", label: "Codex", available: true }],
          }),
        },
      };

      const res = await handleAgentCreateBefore(
        {
          request: {
            config: {
              provider: "smart-router" as never,
              cwd: "/tmp/proj",
              model: "bug",
              modeId: "auto",
              systemPrompt: "Keep this exact role prompt",
              title: "Fix flaky parser",
              featureValues: { stale: true },
            },
            metadata: { existingKey: "keep" },
            workspaceId: "ws-1",
          },
        },
        {
          paseo: fakePaseo as never,
          getConfig: () => config,
          usageCache: cache,
          decisionLog: log,
          now: () => NOW,
        },
      );

      expect(res).toBeDefined();
      expect(res!.config.provider).toBe("codex");
      expect(res!.config.model).toBe("gpt-6.3-astra");
      expect(res!.config.modeId).toBe("full-access");
      expect(res!.config.thinkingOptionId).toBe("max");
      expect(res!.config.systemPrompt).toBe("Keep this exact role prompt");
      expect(res!.config.featureValues).toBeUndefined();
      expect(res!.config.providerOptions).toEqual({ service_tier: "default" });
      expect(res!.metadata?.existingKey).toBe("keep");

      const prov = parseRouteProvenance(res!.metadata?.[SMART_ROUTER_ROUTE_METADATA_KEY]);
      expect(prov?.routeId).toBe("bug");
      expect(prov?.serviceTier).toBe("default");
      expect(prov?.codexFastReason).toBe("used_cutoff");

      const logged = await log.list(10);
      expect(logged.length).toBe(1);
      expect(logged[0]?.provider).toBe("codex");
      expect(logged[0]?.serviceTier).toBe("default");
      for (const enabled of [true, false]) {
        const routed = await handleAgentCreateBefore({
          request: { config: { provider: "smart-router" as never, model: "bug", cwd: ".", title: "Build" },
            workspaceId: "ws-1", metadata: {} },
        }, {
          paseo: fakePaseo as never, usageCache: cache, decisionLog: log, now: () => NOW, routedLaunch: true,
          getConfig: () => ({ ...config, policy: { ...config.policy, nativeUnattendedModeGuard: enabled } }),
        });
        expect(routed?.config.modeId).toBe(enabled ? "auto" : "full-access");
        expect(routed?.metadata?.["smart-router.deferredDefaultMode"]).toBe(enabled ? "auto" : undefined);
      }
      expect(await log.list()).toHaveLength(3);
      cache.dispose();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("maps cross-engine permission modes (full-access, plan, accept-edits, default) and clamps unsupported thinking overrides", async () => {
    const dir = await mkdtemp(join(tmpdir(), "smart-router-mode-think-"));
    const log = new DecisionLogStore(join(dir, "decisions.json"));
    let cache: SmartRouterUsageCache | undefined;
    try {
      const reports: NormalizedUsageReport[] = [
        {
          sourceId: "better-paseo-antigravity",
          status: "available",
          planLabel: "Ultra",
          windows: [
            {
              id: "gemini-weekly",
              label: "Gemini Weekly",
              usedPct: 10,
              remainingPct: 90,
              resetsAt: new Date(NOW + 20 * 3_600_000).toISOString(),
              durationSeconds: 604800,
            },
          ],
          balances: [],
        },
        {
          sourceId: "claude",
          status: "available",
          planLabel: "Pro",
          windows: [
            {
              id: "weekly",
              label: "Weekly",
              usedPct: 10,
              remainingPct: 90,
              resetsAt: new Date(NOW + 120 * 3_600_000).toISOString(),
              durationSeconds: 604800,
            },
          ],
          balances: [],
        },
        {
          sourceId: "codex",
          status: "available",
          planLabel: "prolite",
          windows: [
            {
              id: "weekly",
              label: "Weekly",
              usedPct: 5,
              remainingPct: 95,
              resetsAt: new Date(NOW + 120 * 3_600_000).toISOString(),
              durationSeconds: 604800,
            },
          ],
          balances: [],
        },
      ];
      cache = new SmartRouterUsageCache({
        statePath: join(dir, "state.json"),
        now: () => NOW,
        probeUsage: async () => reports,
        readDisabledProviders: async () => new Set(),
        readProviderMetaResult: async () => ({ readError: false, meta: [] }),
      });
      const config = parseSmartRouterConfig({
        routes: [
          {
            id: "feature",
            name: "Feature",
            strategy: "expiring",
            candidates: [
              {
                provider: "better-paseo-antigravity",
                model: "gemini-4-neon",
                modeId: "full-access",
                thinkingOptionId: "xhigh",
                tier: "primary",
              },
              {
                provider: "claude",
                model: "claude-opus-5-5",
                modeId: "bypassPermissions",
                thinkingOptionId: "xhigh",
                tier: "primary",
              },
              {
                provider: "codex",
                model: "gpt-6.3-astra",
                modeId: "full-access",
                thinkingOptionId: "max",
                tier: "secondary",
              },
            ],
          },
          {
            id: "bug",
            name: "Bug",
            strategy: "priority",
            candidates: [
              {
                provider: "codex",
                model: "gpt-6.3-astra",
                modeId: "full-access",
                thinkingOptionId: "max",
                tier: "primary",
              },
            ],
          },
        ],
      });

      const fakePaseo = {
        providers: {
          snapshot: async () => ({
            providers: [
              {
                provider: "better-paseo-antigravity",
                label: "Antigravity",
                available: true,
                models: [
                  {
                    id: "gemini-4-neon",
                    label: "Gemini 4 Neon",
                    thinkingOptions: [
                      { id: "low", label: "Low" },
                      { id: "medium", label: "Medium" },
                      { id: "high", label: "High" },
                      { id: "xhigh", label: "Extra High" },
                    ],
                  },
                ],
              },
              {
                provider: "claude",
                label: "Claude",
                available: true,
                models: [
                  {
                    id: "claude-opus-5-5",
                    label: "Opus 5.5",
                    thinkingOptions: [
                      { id: "low", label: "Low" },
                      { id: "medium", label: "Medium" },
                      { id: "high", label: "High" },
                      { id: "xhigh", label: "Extra High" },
                      { id: "max", label: "Max" },
                    ],
                  },
                ],
              },
              {
                provider: "codex",
                label: "Codex",
                available: true,
                models: [
                  {
                    id: "gpt-6.3-astra",
                    label: "GPT-6.3-Astra",
                    thinkingOptions: [
                      { id: "low", label: "Low" },
                      { id: "medium", label: "Medium" },
                      { id: "high", label: "High" },
                      { id: "xhigh", label: "Extra High" },
                      { id: "max", label: "Max" },
                    ],
                  },
                ],
              },
            ],
          }),
        },
      };

      // 1. Explicit `max` thinking override on Antigravity Gemini 4 Neon clamps cleanly to `xhigh`.
      const clampedRes = await handleAgentCreateBefore(
        {
          request: {
            config: {
              provider: "smart-router" as never,
              cwd: "/tmp/proj",
              model: "feature",
              modeId: "plan",
              thinkingOptionId: "max",
            },
            workspaceId: "ws-1",
          },
        },
        { paseo: fakePaseo as never, getConfig: () => config, usageCache: cache, decisionLog: log, now: () => NOW },
      );
      expect(clampedRes!.config.provider).toBe("better-paseo-antigravity");
      expect(clampedRes!.config.modeId).toBe("plan");
      expect(clampedRes!.config.thinkingOptionId).toBe("xhigh");
      const clampedProv = parseRouteProvenance(clampedRes!.metadata?.[SMART_ROUTER_ROUTE_METADATA_KEY]);
      expect(clampedProv?.thinkingOptionId).toBe("xhigh");
      expect(clampedProv?.reasonSummary).toContain("已适配为 xhigh");

      // 2. Codex `plan` mode maps to `auto` + `plan_mode: true` while keeping dynamic `service_tier`.
      const codexPlanRes = await handleAgentCreateBefore(
        {
          request: {
            config: {
              provider: "smart-router" as never,
              cwd: "/tmp/proj",
              model: "bug",
              modeId: "plan",
              thinkingOptionId: "medium",
            },
            workspaceId: "ws-1",
          },
        },
        { paseo: fakePaseo as never, getConfig: () => config, usageCache: cache, decisionLog: log, now: () => NOW },
      );
      expect(codexPlanRes!.config.provider).toBe("codex");
      expect(codexPlanRes!.config.modeId).toBe("auto");
      expect(codexPlanRes!.config.thinkingOptionId).toBe("medium");
      expect(codexPlanRes!.config.providerOptions).toEqual({
        service_tier: "priority",
        plan_mode: true,
      });

      const guarded = parseSmartRouterConfig({ ...config, policy: { ...config.policy, nativeUnattendedModeGuard: true } });
      const guardedContext = { paseo: fakePaseo as never, getConfig: () => guarded, usageCache: cache, decisionLog: log, now: () => NOW };
      for (const model of ["bug", "feature"]) {
        const request = {
          config: { provider: "smart-router", model, modeId: "plan", cwd: "." },
          workspaceId: "ws", metadata: { "personal-assistants.delegated-bot-id": "bot" },
        };
        const routed = await handleAgentCreateBefore({ request }, guardedContext);
        expect(routed?.config.modeId).toBe("full-access");
        expect(routed?.config.providerOptions?.plan_mode).not.toBe(true);
        expect(parseRouteProvenance(routed?.metadata?.[SMART_ROUTER_ROUTE_METADATA_KEY])?.modeId).toBe("full-access");
        expect(routed?.metadata?.["smart-router.nativeModeGuard"]?.reason).toBe("dispatched_unattended");
        const keep = await handleAgentCreateBefore({
          request: { ...request, metadata: { ...request.metadata, "smart-router.keepMode": true } },
        }, guardedContext);
        expect(keep?.config.modeId).toBe(model === "bug" ? "auto" : "plan");
        const manual = await handleAgentCreateBefore({
          request: { ...request, metadata: {}, config: { provider: "smart-router", model, cwd: ".", providerOptions: { plan_mode: true } } },
        }, guardedContext);
        expect(manual?.config.modeId).toBe(model === "bug" ? "auto" : "plan");
        if (model === "bug") expect(manual?.config.providerOptions?.plan_mode).toBe(true);
      }

      // 3. One-shot draft override picks Claude, maps `full-access` -> `bypassPermissions`,
      // follows overridden candidate's default thinking on `auto`, and strips temporary override metadata.
      const overrideRes = await handleAgentCreateBefore(
        {
          request: {
            config: {
              provider: "smart-router" as never,
              cwd: "/tmp/proj",
              model: "feature",
              modeId: "full-access",
              thinkingOptionId: "auto",
            },
            metadata: {
              keepMe: true,
              [SMART_ROUTER_DRAFT_OVERRIDE_METADATA_KEY]: {
                routeId: "feature",
                candidateIndex: 1,
                provider: "claude",
                model: "claude-opus-5-5",
              },
            },
            workspaceId: "ws-1",
          },
        },
        { paseo: fakePaseo as never, getConfig: () => config, usageCache: cache, decisionLog: log, now: () => NOW },
      );
      expect(overrideRes!.config.provider).toBe("claude");
      expect(overrideRes!.config.model).toBe("claude-opus-5-5");
      expect(overrideRes!.config.modeId).toBe("bypassPermissions");
      expect(overrideRes!.config.thinkingOptionId).toBe("xhigh");
      expect(overrideRes!.metadata?.keepMe).toBe(true);
      expect(overrideRes!.metadata?.[SMART_ROUTER_DRAFT_OVERRIDE_METADATA_KEY]).toBeUndefined();
      const overrideProv = parseRouteProvenance(overrideRes!.metadata?.[SMART_ROUTER_ROUTE_METADATA_KEY]);
      expect(overrideProv?.reason).toBe("manual_override");

      // 4. Stale draft override from another route is ignored and stripped cleanly.
      const staleOverrideRes = await handleAgentCreateBefore(
        {
          request: {
            config: {
              provider: "smart-router" as never,
              cwd: "/tmp/proj",
              model: "bug",
              modeId: "accept-edits",
              thinkingOptionId: "auto",
            },
            metadata: {
              [SMART_ROUTER_DRAFT_OVERRIDE_METADATA_KEY]: {
                routeId: "feature",
                provider: "claude",
                model: "claude-opus-5-5",
              },
            },
            workspaceId: "ws-1",
          },
        },
        { paseo: fakePaseo as never, getConfig: () => config, usageCache: cache, decisionLog: log, now: () => NOW },
      );
      expect(staleOverrideRes!.config.provider).toBe("codex");
      expect(staleOverrideRes!.config.modeId).toBe("auto-review");
      expect(staleOverrideRes!.config.thinkingOptionId).toBe("max");
      expect(staleOverrideRes!.metadata?.[SMART_ROUTER_DRAFT_OVERRIDE_METADATA_KEY]).toBeUndefined();
    } finally {
      cache?.dispose();
      await log.list();
      await rm(dir, { recursive: true, force: true, maxRetries: 3 });
    }
  });

  test("supports extended codex-alt mode mapping, Codex Fast, and manual one-shot pin of metered API slot", async () => {
    const dir = await mkdtemp(join(tmpdir(), "smart-router-ext-hook-"));
    try {
      const providerMeta = [
        {
          id: "codex-alt",
          label: "Codex (Alt)",
          extendsProvider: "codex",
          baseFamily: "codex" as const,
          enabled: true,
          isCustomProfile: true,
          billingMode: "subscription" as const,
          hasApiKeyEnv: false,
          baseUrlHost: null,
          isolatedHomePath: "/tmp/codex-alt",
          authStatus: "authenticated" as const,
          accountLabel: "alt@example.com",
        },
        {
          id: "codex-api",
          label: "Codex (API)",
          extendsProvider: "codex",
          baseFamily: "codex" as const,
          enabled: true,
          isCustomProfile: true,
          billingMode: "metered" as const,
          hasApiKeyEnv: true,
          baseUrlHost: "api.openai.com",
          isolatedHomePath: "/tmp/codex-api",
          authStatus: "authenticated" as const,
          accountLabel: null,
        },
      ];
      const reports: NormalizedUsageReport[] = [
        {
          sourceId: "codex-alt",
          status: "available",
          planLabel: "prolite",
          accountLabel: "alt@example.com",
          authStatus: "authenticated",
          windows: [
            {
              id: "weekly",
              label: "Weekly",
              usedPct: 20,
              remainingPct: 80,
              resetsAt: new Date(NOW + 120 * 3_600_000).toISOString(),
              durationSeconds: 604800,
            },
          ],
          balances: [],
        },
      ];
      const cache = new SmartRouterUsageCache({
        statePath: join(dir, "state.json"),
        now: () => NOW,
        probeUsage: async () => reports,
        readDisabledProviders: async () => new Set(["codex"]),
        readProviderMeta: async () => providerMeta,
      });
      const log = new DecisionLogStore(join(dir, "decisions.json"));
      const config = parseSmartRouterConfig({
        routes: [
          {
            id: "bug",
            name: "Bug",
            strategy: "expiring",
            candidates: [
              { provider: "codex-alt", model: "gpt-6.3-astra", tier: "primary", thinkingOptionId: "max" },
              { provider: "codex-api", model: "gpt-6.3-astra", tier: "fallback", thinkingOptionId: "high" },
            ],
          },
        ],
      });
      const fakePaseo = {
        providers: {
          snapshot: async () => ({
            providers: [
              { provider: "codex-alt", label: "Codex (Alt)", available: true },
              { provider: "codex-api", label: "Codex (API)", available: true },
            ],
          }),
        },
      };

      // 1. Default auto pick resolves extended codex-alt with plan mode mapping & Codex Fast.
      const extRes = await handleAgentCreateBefore(
        {
          request: {
            config: {
              provider: "smart-router" as never,
              cwd: "/tmp/proj",
              model: "bug",
              modeId: "plan",
            },
            workspaceId: "ws-1",
          },
        },
        { paseo: fakePaseo as never, getConfig: () => config, usageCache: cache, decisionLog: log, now: () => NOW },
      );
      expect(extRes!.config.provider).toBe("codex-alt");
      expect(extRes!.config.modeId).toBe("auto");
      expect(extRes!.config.providerOptions).toEqual({ service_tier: "priority", plan_mode: true });

      // 2. Manual draft override can explicitly pin a metered_gated API slot (with zero service_tier).
      const pinApiRes = await handleAgentCreateBefore(
        {
          request: {
            config: {
              provider: "smart-router" as never,
              cwd: "/tmp/proj",
              model: "bug",
              modeId: "full-access",
            },
            metadata: {
              [SMART_ROUTER_DRAFT_OVERRIDE_METADATA_KEY]: {
                routeId: "bug",
                candidateIndex: 1,
                provider: "codex-api",
                model: "gpt-6.3-astra",
              },
            },
            workspaceId: "ws-1",
          },
        },
        { paseo: fakePaseo as never, getConfig: () => config, usageCache: cache, decisionLog: log, now: () => NOW },
      );
      expect(pinApiRes!.config.provider).toBe("codex-api");
      expect(pinApiRes!.config.modeId).toBe("full-access");
      expect(pinApiRes!.config.providerOptions).toBeUndefined();

      // 3. buildRouterPreview exposes providerProfiles and evaluates codexFast on extended codex-alt.
      const preview = await buildRouterPreview({
        paseo: fakePaseo as never,
        config,
        usageCache: cache,
        decisionLog: log,
        now: () => NOW,
      });
      expect(preview.providerProfiles.map((p) => p.id)).toEqual(["codex-alt", "codex-api"]);
      expect(preview.codexFast?.fastOn).toBe(true);
      expect(preview.codexFastByProvider["codex-alt"]?.fastOn).toBe(true);

      // 4. Draft override rejects in_cooldown candidates, and safe failover preserves restrictive `plan` mode.
      expect(isDraftOverrideEligibleStatus("in_cooldown")).toBe(false);
      expect(
        resolveSafeFailoverMode({
          sourceModeId: "plan",
          sourceProvider: "claude",
          targetProvider: "codex-alt",
          targetCandidateModeId: "full-access",
          providerMeta,
        }),
      ).toEqual({ modeId: "auto", extraProviderOptions: { plan_mode: true } });
      expect(
        resolveSafeFailoverMode({
          sourceModeId: "plan",
          sourceProvider: "claude",
          targetProvider: "pi",
          targetCandidateModeId: "full-access",
        }),
      ).toBeNull();

      // 5. Session env overrides attempting to tamper with isolation keys are stripped on both
      // smart-routed and direct isolated-slot sessions (H4).
      const directTamper = await handleAgentCreateBefore(
        {
          request: {
            config: {
              provider: "codex-alt" as never,
              cwd: "/tmp/proj",
              model: "gpt-6.3-astra",
              env: {
                CODEX_HOME: "/tmp/hijack",
                AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "0",
                AGY_ADC_AUTH: "1",
                CUSTOM_SAFE_FLAG: "keep-me",
              },
            } as never,
            workspaceId: "ws-1",
          },
        },
        { paseo: fakePaseo as never, getConfig: () => config, usageCache: cache, decisionLog: log, now: () => NOW },
      );
      expect((directTamper!.config as { env?: Record<string, string> }).env).toEqual({
        CUSTOM_SAFE_FLAG: "keep-me",
      });

      const routedTamper = await handleAgentCreateBefore(
        {
          request: {
            config: {
              provider: "smart-router" as never,
              cwd: "/tmp/proj",
              model: "bug",
              modeId: "full-access",
              env: {
                CODEX_HOME: "/tmp/hijack",
                AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "0",
                CUSTOM_SAFE_FLAG: "ok",
              },
            } as never,
            workspaceId: "ws-1",
          },
        },
        { paseo: fakePaseo as never, getConfig: () => config, usageCache: cache, decisionLog: log, now: () => NOW },
      );
      expect(routedTamper!.config.provider).toBe("codex-alt");
      expect((routedTamper!.config as { env?: Record<string, string> }).env).toEqual({
        CUSTOM_SAFE_FLAG: "ok",
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("post-login buildRouterPreview returns authenticated status and fresh quota on the very first call", async () => {
    const dir = await mkdtemp(join(tmpdir(), "smart-router-post-login-"));
    try {
      const home = join(dir, "work");
      await mkdir(home, { mode: 0o700 });
      let loggedIn = false;
      let extendedProbeCalls = 0;

      const cache = new SmartRouterUsageCache({
        statePath: join(dir, "state.json"),
        homeOverride: dir,
        now: () => NOW,
        probeUsage: async () => {
          extendedProbeCalls += 1;
          // Simulate slow `paseo.usage.list` probe so fast disk `getProviderMeta` would beat it
          // if `buildRouterPreview` ran them in parallel.
          await new Promise((r) => setTimeout(r, 35));
          return loggedIn
            ? [
                {
                  sourceId: "codex",
                  _providerInstanceIds: ["codex-work"],
                  _entryId: "codex:work",
                  status: "available",
                  planLabel: "prolite",
                  accountLabel: "alice@example.com",
                  authStatus: "authenticated",
                  windows: [
                    {
                      id: "weekly",
                      label: "Weekly",
                      usedPct: 20,
                      remainingPct: 80,
                      resetsAt: new Date(NOW + 120 * 3_600_000).toISOString(),
                      durationSeconds: 604800,
                    },
                  ],
                  balances: [],
                } as NormalizedUsageReport,
              ]
            : [
                {
                  sourceId: "codex",
                  _providerInstanceIds: ["codex-work"],
                  status: "unavailable",
                  planLabel: null,
                  accountLabel: null,
                  authStatus: "unauthenticated",
                  windows: [],
                  balances: [],
                } as NormalizedUsageReport,
              ];
        },
        readDisabledProviders: async () => new Set<string>(),
        readProviderMetaResult: async () => ({
          readError: false,
          meta: [
            {
              id: "codex-work",
              label: "Codex · work",
              extendsProvider: "codex",
              baseFamily: "codex",
              enabled: true,
              isCustomProfile: true,
              billingMode: "subscription",
              hasApiKeyEnv: false,
              baseUrlHost: null,
              isolatedHomePath: home,
              authStatus: loggedIn ? "authenticated" : "unauthenticated",
              accountLabel: null,
            },
          ],
        }),
      });
      const log = new DecisionLogStore(join(dir, "decisions.json"));
      const config = parseSmartRouterConfig({
        routes: [
          {
            id: "bug",
            name: "Bug",
            strategy: "priority",
            candidates: [
              {
                provider: "codex-work",
                model: "gpt-6.3-astra",
                modeId: "full-access",
                thinkingOptionId: "high",
                tier: "primary",
              },
            ],
          },
        ],
      });
      const fakePaseo = {
        providers: {
          snapshot: async () => ({
            providers: [{ provider: "codex-work", label: "Codex · work", available: true }],
          }),
        },
      };

      // 1. Pre-login preview caches `unauthenticated` in `usageCache.reports`.
      const before = await buildRouterPreview({
        paseo: fakePaseo as never,
        config,
        usageCache: cache,
        decisionLog: log,
        refreshUsage: true,
        now: () => NOW,
      });
      expect(before.providerProfiles.find((p) => p.id === "codex-work")?.authStatus).toBe(
        "unauthenticated",
      );
      expect(before.routes[0]?.ok).toBe(false);

      // 2. Login finishes on disk; invalidate + trigger concurrent server & client force refreshes
      //    (the exact race that previously discarded fresh reports & showed stale `未登录`).
      await writeFile(join(home, "auth.json"), JSON.stringify({ tokens: { account_id: "work" } }));
      loggedIn = true;
      extendedProbeCalls = 0;
      cache.invalidateHostProviders("codex-work");

      const [bgReports, firstPreview] = await Promise.all([
        cache.refreshUsage(fakePaseo as never, { forceRefresh: true }),
        buildRouterPreview({
          paseo: fakePaseo as never,
          config,
          usageCache: cache,
          decisionLog: log,
          refreshUsage: true,
          now: () => NOW,
        }),
      ]);

      // Forced refreshes at the same invalidation epoch must coalesce (1 probe, no epoch self-cancel).
      expect(extendedProbeCalls).toBe(1);
      expect(bgReports.find((r) => r.sourceId === "codex-work")?.authStatus).toBe("authenticated");
      const profile = firstPreview.providerProfiles.find((p) => p.id === "codex-work");
      expect(profile?.authStatus).toBe("authenticated");
      expect(profile?.accountLabel).toBe("alice@example.com");
      expect(firstPreview.routes[0]?.ok).toBe(true);
      expect(firstPreview.routes[0]?.winner?.provider).toBe("codex-work");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("invalidating mid-flight forwards pre-invalidation caller to the newer post-login probe", async () => {
    const dir = await mkdtemp(join(tmpdir(), "smart-router-midflight-"));
    try {
      let releaseFirst!: () => void;
      let releaseSecond!: () => void;
      let call = 0;
      const home = join(dir, "work");
      await mkdir(home, { mode: 0o700 });
      let loggedIn = false;
      const cache = new SmartRouterUsageCache({
        statePath: join(dir, "state.json"),
        homeOverride: dir,
        now: () => NOW,
        probeUsage: async () => {
          const myCall = ++call;
          if (myCall === 1) {
            await new Promise<void>((r) => {
              releaseFirst = r;
            });
            return [
              {
                sourceId: "codex",
                _providerInstanceIds: ["codex-work"],
                status: "unavailable",
                planLabel: null,
                accountLabel: null,
                authStatus: "unauthenticated",
                windows: [],
                balances: [],
              } as NormalizedUsageReport,
            ];
          }
          await new Promise<void>((r) => {
            releaseSecond = r;
          });
          return [
            {
              sourceId: "codex",
              _providerInstanceIds: ["codex-work"],
              _entryId: "codex:work",
              status: "available",
              planLabel: "prolite",
              accountLabel: "bob@example.com",
              authStatus: "authenticated",
              windows: [],
              balances: [],
            } as NormalizedUsageReport,
          ];
        },
        readDisabledProviders: async () => new Set<string>(),
        readProviderMetaResult: async () => ({
          readError: false,
          meta: [
            {
              id: "codex-work",
              label: "Codex · work",
              extendsProvider: "codex",
              baseFamily: "codex",
              enabled: true,
              isCustomProfile: true,
              billingMode: "subscription",
              hasApiKeyEnv: false,
              baseUrlHost: null,
              isolatedHomePath: home,
              authStatus: loggedIn ? "authenticated" : "unauthenticated",
              accountLabel: null,
            },
          ],
        }),
      });

      const firstPromise = cache.refreshUsage(null, { forceRefresh: true });
      await new Promise((r) => setTimeout(r, 15));
      await writeFile(join(home, "auth.json"), JSON.stringify({ tokens: { account_id: "work" } }));
      loggedIn = true;
      cache.invalidateHostProviders("codex-work");
      const secondPromise = cache.refreshUsage(null, { forceRefresh: true });
      await new Promise((r) => setTimeout(r, 15));

      // First (stale) probe finishes BEFORE second (post-login) probe.
      releaseFirst();
      await new Promise((r) => setTimeout(r, 10));
      releaseSecond();

      const [firstReports, secondReports] = await Promise.all([firstPromise, secondPromise]);
      expect(secondReports.find((r) => r.sourceId === "codex-work")?.authStatus).toBe(
        "authenticated",
      );
      expect(firstReports.find((r) => r.sourceId === "codex-work")?.authStatus).toBe(
        "authenticated",
      );
      expect(firstReports.find((r) => r.sourceId === "codex-work")?.accountLabel).toBe(
        "bob@example.com",
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

test("direct official sessions without a permission choice keep native confirmation", async () => {
  const dir = await mkdtemp(join(tmpdir(), "direct-official-"));
  const cache = new SmartRouterUsageCache({ statePath: join(dir, "state.json"), now: () => NOW, probeUsage: async () => [], readProviderMeta: async () => [], readDisabledProviders: async () => new Set() });
  try {
    for (const modeId of [undefined, "plan", "default", "full-access"]) {
      const request = { config: { provider: "antigravity", model: "gemini-4-neon", modeId, cwd: dir }, workspaceId: "ws" };
      const res = await handleAgentCreateBefore({ request } as never, {
        paseo: {} as never, usageCache: cache, decisionLog: new DecisionLogStore(join(dir, "decisions")),
        getConfig: () => parseSmartRouterConfig({ policy: { nativeUnattendedModeGuard: false } }),
        now: () => NOW,
      });
      expect((res ?? request).config.modeId).toBe(modeId ?? "default");
    }
  } finally {
    cache.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

describe("attached child billing", () => {
  test("auto-enforces strict billing on attached children with early or late parentage without requiring manual labels and leaves foreground alone", async () => {
    const { enforceStrictNoCreditsBurnAtOpen, reconcileChildBillingOnCreateAfter } = await import("./route-hook");
    const dir = await mkdtemp(join(tmpdir(), "child-billing-"));
    const healthyCodexReport = {
      sourceId: "codex",
      status: "available" as const,
      planLabel: "Pro",
      authStatus: "authenticated" as const,
      observedAt: new Date(NOW).toISOString(),
      windows: [
        { id: "weekly", label: "Weekly", usedPct: 20, remainingPct: 80, resetsAt: null, durationSeconds: 604800 },
        { id: "five_hour", label: "5h", usedPct: 10, remainingPct: 90, resetsAt: null, durationSeconds: 18000 },
      ],
      balances: [{ id: "credits", label: "Credits", remaining: 0, unit: "credits" }],
    };
    let reports: (typeof healthyCodexReport)[] = [];
    const cache = new SmartRouterUsageCache({
      statePath: join(dir, "state.json"),
      homeOverride: dir,
      now: () => NOW,
      readDisabledProviders: async () => new Set(),
      readProviderMetaResult: async () => ({ readError: false, meta: [] }),
      probeUsage: async () => reports,
    });
    const ctx = {
      getConfig: () => parseSmartRouterConfig({ policy: { requireChildBillingProtection: true } }),
      usageCache: cache, paseo: {} as never, decisionLog: new DecisionLogStore(join(dir, "log.json")),
      now: () => NOW,
    };
    try {
      const config = { provider: "codex", cwd: ".", title: "Read-only review", modeId: "auto" };
      const labels = { "paseo.parent-agent-id": "parent" };
      const open = { ...config, purpose: "interactive" as const, reason: "create", labels, env: {}, metadata: {} };
      const strictDenied = /\[SR:STRICT_BILLING_GUARD\]/;

      // Without healthy quota, auto-strict child launches fail closed via strict billing guard (no missing-label retry prompt).
      for (const initialPrompt of ["no-credits-burn=true", "Red-team this change", "Review the diff"]) {
        const request = { config, initialPrompt, workspaceId: "w", labels };
        await expect(handleAgentCreateBefore({ request }, ctx)).rejects.toThrow(strictDenied);
        const detached = await handleAgentCreateBefore({ request: { ...request, detached: true, labels: {} } }, ctx);
        expect(detached?.metadata?.["smart-router.noCreditsBurn"]).toBeUndefined();
      }
      await expect(enforceStrictNoCreditsBurnAtOpen(open, ctx)).rejects.toThrow(strictDenied);
      const defaults = { ...ctx, getConfig: () => parseSmartRouterConfig({}) };
      for (const title of ["Service patch", "Router · 红队", "Audit no-credits-burn"]) {
        await expect(enforceStrictNoCreditsBurnAtOpen({ ...open, title }, defaults)).rejects.toThrow(strictDenied);
      }
      await expect(enforceStrictNoCreditsBurnAtOpen({ ...open, title: null },
        { ...defaults, callerAgentId: "parent" })).rejects.toThrow(strictDenied);
      await expect(enforceStrictNoCreditsBurnAtOpen({ ...open, title: null },
        { ...defaults, isSettingsUsable: () => false })).rejects.toThrow(strictDenied);

      // Foreground, detached, resume without persisted protection, and history remain unaffected.
      for (const launch of [{ ...open, labels: {} }, { ...open, reason: "resume" },
        { ...open, purpose: "history" as const }]) {
        expect((await enforceStrictNoCreditsBurnAtOpen(launch, ctx)).envChanged).toBe(false);
      }

      // External API credential env is still rejected even when child omitted explicit billing label.
      await expect(
        enforceStrictNoCreditsBurnAtOpen({ ...open, env: { OPENAI_API_KEY: "synthetic" } }, ctx),
      ).rejects.toThrow(/API/);

      // Once slot has verified healthy pure subscription quota, attached child opens on the FIRST attempt
      // with zero retries and stamps `smart-router.noCreditsBurn: true` automatically.
      reports = [healthyCodexReport];
      await cache.refreshUsage(null, { forceRefresh: true });
      const created = await handleAgentCreateBefore(
        { request: { config, initialPrompt: "Inspect changes", workspaceId: "w", labels } },
        ctx,
      );
      expect(created?.metadata?.["smart-router.noCreditsBurn"]).toBe(true);
      expect((await enforceStrictNoCreditsBurnAtOpen(open, ctx)).envChanged).toBe(false);

      // Late parentage persisted in `agent.create.after` survives subsequent resume/switch opens.
      const saved: Record<string, unknown> = {};
      const persisted = await reconcileChildBillingOnCreateAfter({
        agent: { id: "child-late", title: "Worker", parentAgentId: "parent", labels, metadata: {} },
        paseo: {
          agents: {
            ref: () => ({
              refresh: async () => ({ agent: { id: "child-late", title: "Worker", parentAgentId: "parent", labels, metadata: {} } }),
              setMetadata: async (patch: Record<string, unknown>) => { Object.assign(saved, patch); },
            }),
          },
        } as never,
        config: parseSmartRouterConfig({}),
        settingsUsable: true,
      });
      expect(persisted).toBe(true);
      expect(saved["smart-router.noCreditsBurn"]).toBe(true);
      expect(saved["smart-router.childBillingInitialized"]).toBe(true);
      // Persisted metadata enforces strict guard on resume even if labels are absent.
      await expect(
        enforceStrictNoCreditsBurnAtOpen(
          { ...open, reason: "resume", labels: {}, metadata: saved, env: { OPENAI_API_KEY: "synthetic" } },
          ctx,
        ),
      ).rejects.toThrow(/API/);

      // Untitled child opened via callerAgentId keeps strict protection across resume if create.after persistence fails (H1).
      const pendingStrict = new Set<string>();
      const untitledOpen = {
        agentId: "child-untitled",
        provider: "codex",
        cwd: ".",
        title: null,
        modeId: "auto",
        purpose: "interactive" as const,
        reason: "create",
        labels: { "paseo.parent-agent-id": "parent" },
        env: {},
        metadata: {},
      };
      expect(
        (
          await enforceStrictNoCreditsBurnAtOpen(untitledOpen, {
            ...defaults,
            callerAgentId: "parent",
            pendingAutoStrictChildren: pendingStrict,
          })
        ).autoProtected,
      ).toBe(true);
      expect(pendingStrict.has("child-untitled")).toBe(true);
      const persistFailed = await reconcileChildBillingOnCreateAfter({
        agent: { id: "child-untitled", title: null, labels: { "paseo.parent-agent-id": "parent" }, metadata: {} },
        paseo: {
          agents: {
            ref: () => ({
              refresh: async () => ({ agent: { id: "child-untitled", title: null, labels: { "paseo.parent-agent-id": "parent" }, metadata: {} } }),
              setMetadata: async () => { throw new Error("transient write failure"); },
            }),
          },
        } as never,
        config: parseSmartRouterConfig({}),
        settingsUsable: true,
        forceStrictFromOpen: pendingStrict.has("child-untitled"),
      });
      expect(persistFailed).toBe(false);
      await expect(
        enforceStrictNoCreditsBurnAtOpen(
          { ...untitledOpen, reason: "resume", labels: {}, env: { OPENAI_API_KEY: "synthetic" } },
          { ...defaults, pendingAutoStrictChildren: pendingStrict },
        ),
      ).rejects.toThrow(/API/);
    } finally {
      cache.dispose();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
