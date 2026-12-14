import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SMART_ROUTER_ROUTE_METADATA_KEY, parseRouteProvenance } from "../shared/route-metadata";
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
});
