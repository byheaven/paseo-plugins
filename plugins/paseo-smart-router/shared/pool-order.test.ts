import { expect, test } from "bun:test";
import { parseSmartRouterConfig, smartRouteConfigSchema } from "./settings";
import { resolveSmartRoute, selectSameFamilyDirectReroute } from "./routing-engine";
import { providerRuntimeMetaSchema } from "./provider-family";
import type { NormalizedUsageReport } from "./usage-types";

const nowMs = Date.parse("2026-12-26T12:00:00Z");
const policy = { ...parseSmartRouterConfig({}).policy, expiringWindowHours: 48 };
const after = (hours: number) => new Date(nowMs + hours * 3_600_000).toISOString();

function usage(sourceId: string, hours: number | null, remaining: number, shortUsed = 10): NormalizedUsageReport {
  const partner = sourceId === "antigravity";
  return {
    sourceId, status: "available", planLabel: "pro", balances: [],
    windows: [
      { id: partner ? "3p-weekly" : "weekly", label: "Week", usedPct: 100 - remaining,
        remainingPct: remaining, resetsAt: hours === null ? null : after(hours) },
      { id: partner ? "3p-5h" : "five_hour", label: "Session", usedPct: shortUsed,
        remainingPct: 100 - shortUsed, resetsAt: after(3) },
    ],
  };
}

const design = smartRouteConfigSchema.parse({
  id: "design", name: "Design", strategy: "priority", failoverPolicy: { mode: "wait_only" },
  candidates: [
    { provider: "claude", model: "claude-opus-5-6", tier: "primary", thinkingOptionId: "high" },
    { provider: "antigravity", model: "claude-opus-5-5", tier: "secondary", thinkingOptionId: "high" },
    { provider: "antigravity", model: "gemini-4-neon", tier: "secondary", thinkingOptionId: "xhigh" },
  ],
});

test("design compares the two Opus pools across tiers without borrowing Gemini or bypassing short-window protection", () => {
  const pick = (native: NormalizedUsageReport, hosted: NormalizedUsageReport, strict = false) =>
    resolveSmartRoute({ route: design, reports: [native, hosted], policy, nowMs, strictNoCreditsBurn: strict });
  const native = usage("claude", 47, 95);
  const hosted = usage("antigravity", 10, 20);
  expect(pick(native, hosted)).toMatchObject({
    ok: true, winner: { provider: "antigravity", model: "claude-opus-5-5", tier: "secondary", reason: "expiring" },
  });
  expect(pick(usage("claude", 4, 5), hosted)).toMatchObject({ winner: { provider: "claude" } });
  expect(pick(native, usage("antigravity", 3, 99, 95))).toMatchObject({ winner: { provider: "claude" } });
  expect(pick(usage("claude", 3, 99, 96), hosted)).toMatchObject({ winner: { provider: "antigravity" } });
  expect(pick(native, usage("antigravity", null, 100, 0))).toMatchObject({ winner: { provider: "claude" } });
  expect(pick(usage("claude", 120, 60), usage("antigravity", 119, 61))).toMatchObject({
    winner: { provider: "claude" },
  });
  expect(pick(usage("claude", 120, 20), usage("antigravity", 80, 80))).toMatchObject({
    winner: { provider: "antigravity", reason: "burn_urgency" },
  });
  expect(pick(usage("claude", 40, 10, 95), usage("antigravity", 8, 90, 98), true)).toMatchObject({ ok: false });
});

test("Codex ordering applies to each tier and direct replacements, preserving healthy pins and strict exclusions", () => {
  const ids = ["codex", "codex-next", "codex-third"];
  const providerMeta = ids.map(id => providerRuntimeMetaSchema.parse({ id, label: id, baseFamily: "codex" }));
  const reports = [usage("codex", 120, 90), usage("codex-next", 8, 8), usage("codex-third", 4, 3)];
  const model = "gpt-6.3-astra";
  for (const tier of ["primary", "secondary", "fallback"]) {
    const route = smartRouteConfigSchema.parse({
      id: "bug", name: "Bug", strategy: "priority", candidates: ids.map(provider => ({ provider, model, tier })),
    });
    const input = { route, policy, reports, providerMeta, nowMs };
    expect(resolveSmartRoute(input)).toMatchObject({ winner: { provider: "codex-third", reason: "expiring" } });
    expect(resolveSmartRoute({
      ...input, strictNoCreditsBurn: true, providerControls: parseSmartRouterConfig({
        providerControls: { "codex-third": { allowCreditsBurn: true } },
      }).providerControls,
    })).toMatchObject({ winner: { provider: "codex-next" } });
    const direct = { ...input, routes: [route], slotIds: ids, requestedProvider: "codex",
      requestedModel: model, baseFamily: "codex" as const };
    expect(selectSameFamilyDirectReroute(direct)).toMatchObject({ reroute: false, reason: "requested_healthy" });
    expect(selectSameFamilyDirectReroute({ ...direct, disabledProviders: new Set(["codex"]) }))
      .toMatchObject({ reroute: true, targetProvider: "codex-third" });
  }
});

test("selection keeps catalog proof, true deadlines in the last 15 minutes and model-family recovery", () => {
  const native = usage("claude", 0.2, 80);
  const hosted = usage("antigravity", 0.1, 10);
  const input = { route: design, reports: [native, hosted], policy, nowMs };
  expect(resolveSmartRoute(input)).toMatchObject({ winner: { provider: "antigravity" } });
  expect(resolveSmartRoute({
    ...input, catalog: [{ id: "antigravity", models: [{ id: "gemini-4-neon" }] }],
  })).toMatchObject({ winner: { provider: "claude" } });

  const pool = usage("antigravity", 0.5, 90);
  hosted.windows.push(...pool.windows.map(w => ({ ...w, id: w.id.replace("3p-", "gemini-") })));
  const route = smartRouteConfigSchema.parse({
    id: "work", name: "Work", strategy: "priority",
    candidates: [...design.candidates].reverse().map(c => ({ ...c, tier: "primary" })),
  });
  expect(resolveSmartRoute({
    ...input, route, preferSameFamily: "anthropic",
    excludeCandidates: [{ provider: "antigravity", model: "claude-opus-5-5" }],
  })).toMatchObject({ winner: { provider: "claude" } });
});

test("Opus overflow compares same-tier peers after the primary family, preserving distinct fallback tiers", () => {
  const [native, hosted, google] = design.candidates;
  const pick = (tier: "secondary" | "fallback", primary = false) => {
    const partner = usage("antigravity", 120, 90);
    if (primary) {
      partner.windows.push(...partner.windows.map(w => ({ ...w, id: w.id.replace("3p-", "gemini-") })));
    }
    const route = smartRouteConfigSchema.parse({
      id: "feature", name: "Feature", strategy: "priority",
      candidates: [{ ...google, tier: "primary" }, hosted, { ...native, tier }],
    });
    return resolveSmartRoute({ route, policy, nowMs, reports: [usage("claude", 6, 20), partner] });
  };
  expect(pick("secondary")).toMatchObject({ winner: { provider: "claude", tier: "secondary" } });
  expect(pick("secondary", true)).toMatchObject({ winner: { model: "gemini-4-neon" } });
  expect(pick("fallback")).toMatchObject({ winner: { provider: "antigravity", model: "claude-opus-5-5" } });
});

test("cold or model-less catalogs keep configured Codex peers eligible, while explicit mismatches stay excluded", () => {
  const ids = ["codex", "codex-next"];
  const model = "gpt-6.3-astra";
  const route = smartRouteConfigSchema.parse({
    id: "bug", name: "Bug", strategy: "priority", candidates: ids.map(provider => ({ provider, model, tier: "primary" })),
  });
  const providerMeta = ids.map(id => providerRuntimeMetaSchema.parse({ id, label: id, baseFamily: "codex" }));
  const input = { route, policy, nowMs, providerMeta, reports: [usage("codex", 120, 60), usage("codex-next", 4, 20)] };
  for (const catalog of [[], ids.map(id => ({ id, models: [] }))]) {
    expect(resolveSmartRoute({ ...input, catalog })).toMatchObject({
      winner: { provider: "codex-next", reason: "expiring" },
    });
  }
  expect(resolveSmartRoute({ ...input, catalog: [{ id: "codex-next", models: [{ id: "other" }] }] }))
    .toMatchObject({ winner: { provider: "codex" } });
  expect(resolveSmartRoute({ ...input, reports: [usage("codex", 120, 60), usage("codex-next", 119, 61)] }))
    .toMatchObject({ winner: { provider: "codex", reason: "primary_order", reasonSummary: expect.stringContaining("configured order") } });
});

test("an idle full partner allowance with disabled session follows the shared ignition classifier", () => {
  const partner = usage("antigravity", 10, 100, 0);
  partner.windows = [{ ...partner.windows[0]!, fiveHourDisabled: true }];
  const input = { route: design, policy, nowMs, reports: [usage("claude", 80, 80), partner] };
  const result = resolveSmartRoute(input);
  expect(result).toMatchObject({ winner: { provider: "claude" } });
  expect(result.evaluations[1]).toMatchObject({ unactivated: true, isExpiring: false, burnUrgency: null });
  partner.windows = usage("antigravity", 10, 100, 0).windows;
  expect(resolveSmartRoute(input)).toMatchObject({ winner: { provider: "antigravity", reason: "expiring" } });
});
