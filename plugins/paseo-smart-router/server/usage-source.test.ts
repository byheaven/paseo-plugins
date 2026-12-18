import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseSmartRouterConfig } from "../shared/settings";
import type { NormalizedUsageReport } from "../shared/usage-types";
import { DEEPSEEK_USAGE_SOURCE_ID } from "./deepseek-usage-source";
import { SmartRouterUsageCache } from "./usage-cache";
import { createSmartRouterUsageSource } from "./usage-source";

const NOW = Date.parse("2026-12-14T12:00:00Z");

describe("createSmartRouterUsageSource", () => {
  test("hides host-summary from global and other-provider discovery while keeping it for smart-router session target discovery", async () => {
    const dir = await mkdtemp(join(tmpdir(), "smart-router-usage-src-"));
    try {
      const reports: NormalizedUsageReport[] = [
        {
          sourceId: "better-paseo-antigravity",
          status: "available",
          planLabel: "Ultra",
          windows: [
            {
              id: "gemini-weekly",
              label: "Gemini · Weekly",
              usedPct: 20,
              remainingPct: 80,
              resetsAt: new Date(NOW + 96 * 3_600_000).toISOString(),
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
              usedPct: 10,
              remainingPct: 90,
              resetsAt: new Date(NOW + 120 * 3_600_000).toISOString(),
              durationSeconds: 604800,
            },
          ],
          balances: [],
        },
      ];

      const cache = new SmartRouterUsageCache({
        statePath: join(dir, "state.json"),
        homeOverride: dir,
        now: () => NOW,
        probeUsage: async () => reports,
        readDisabledProviders: async () => new Set<string>(),
        readProviderMetaResult: async () => ({ readError: false, meta: [] }),
        probeExtendedProfiles: async () => [],
      });
      await cache.refreshUsage(null, { forceRefresh: true });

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
                thinkingOptionId: "xhigh",
                tier: "primary",
              },
              {
                provider: "codex",
                model: "gpt-6.3-astra",
                thinkingOptionId: "max",
                tier: "secondary",
              },
            ],
          },
        ],
      });

      const source = createSmartRouterUsageSource({
        getConfig: () => config,
        usageCache: cache,
      });

      expect(await source.discover({ kind: "global" })).toEqual([]);
      expect(
        await source.discover({ kind: "session", provider: "codex", env: {} }),
      ).toEqual([]);

      const targetAccounts = await source.discover({
        kind: "session",
        provider: "smart-router",
        model: "feature",
        env: {},
      });
      expect(targetAccounts.length).toBe(1);
      expect(targetAccounts[0]?.key).toBe("host-summary");
      expect(targetAccounts[0]?.report?.status).toBe("available");
      if (targetAccounts[0]?.report?.status === "available") {
        expect(targetAccounts[0].report.windows.map((w) => w.id)).toEqual([
          "better-paseo-antigravity:gemini-weekly",
          "codex:weekly",
        ]);
        expect(
          targetAccounts[0].report.details?.some(
            (d) =>
              d.id === "route:feature" &&
              d.value.includes("better-paseo-antigravity/gemini-4-neon"),
          ),
        ).toBe(true);
        expect(
          targetAccounts[0].report.details?.some((d) => d.id === "codex-fast"),
        ).toBe(true);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("SmartRouterUsageCache filters out Smart Router's own DeepSeek usage source so display-only balances never enter routing or stateEpoch churn", async () => {
    const dir = await mkdtemp(join(tmpdir(), "smart-router-usage-filter-"));
    try {
      const cache = new SmartRouterUsageCache({
        statePath: join(dir, "state.json"),
        now: () => NOW,
        probeUsage: async () => [
          {
            sourceId: DEEPSEEK_USAGE_SOURCE_ID,
            status: "available",
            planLabel: null,
            windows: [],
            balances: [{ id: "balance_usd", label: "Balance (USD)", remaining: 12.5, unit: "usd" }],
          },
          {
            sourceId: "codex",
            status: "available",
            planLabel: "prolite",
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
        ],
        readDisabledProviders: async () => new Set<string>(),
        readProviderMetaResult: async () => ({ readError: false, meta: [] }),
        probeExtendedProfiles: async () => [],
      });

      const refreshed = await cache.refreshUsage(null, { forceRefresh: true });
      expect(refreshed.map((r) => r.sourceId)).toEqual(["codex"]);
      expect(cache.peekReports().map((r) => r.sourceId)).toEqual(["codex"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
