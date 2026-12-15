import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  SMART_ROUTER_DRAFT_OVERRIDE_METADATA_KEY,
  SMART_ROUTER_ROUTE_METADATA_KEY,
  parseRouteProvenance,
} from "../shared/route-metadata";
import { parseSmartRouterConfig } from "../shared/settings";
import type { NormalizedUsageReport } from "../shared/usage-types";
import { DecisionLogStore } from "./decision-log";
import { handleAgentCreateBefore } from "./route-hook";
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
              usedPct: 75,
              remainingPct: 25,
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
      expect(prov?.codexFastReason).toBe("pace_throttled");

      const logged = await log.list(10);
      expect(logged.length).toBe(1);
      expect(logged[0]?.provider).toBe("codex");
      expect(logged[0]?.serviceTier).toBe("default");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("maps cross-engine permission modes (full-access, plan, accept-edits, default) and clamps unsupported thinking overrides", async () => {
    const dir = await mkdtemp(join(tmpdir(), "smart-router-mode-think-"));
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
      const cache = new SmartRouterUsageCache({
        statePath: join(dir, "state.json"),
        now: () => NOW,
        probeUsage: async () => reports,
        readDisabledProviders: async () => new Set(),
      });
      const log = new DecisionLogStore(join(dir, "decisions.json"));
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
      await rm(dir, { recursive: true, force: true });
    }
  });
});
