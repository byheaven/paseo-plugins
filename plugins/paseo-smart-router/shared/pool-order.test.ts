import { expect, test } from "bun:test";
import { parseSmartRouterConfig, smartRouteConfigSchema } from "./settings";
import { resolveSmartRoute, selectSameFamilyDirectReroute, type ResolveRouteInput } from "./routing-engine";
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

const work = smartRouteConfigSchema.parse({
  id: "work", name: "Work", strategy: "expiring",
  candidates: [
    { provider: "codex", model: "gpt-6.3-astra", tier: "primary" },
    { provider: "claude", model: "claude-opus-5-6", tier: "secondary" },
  ],
});

test("only expiring routes borrow a secondary with measured 5h headroom, until 60%", () => {
  const primary = usage("codex", 120, 90);
  const pick = (short: number, hours = 48, remaining = 20) => resolveSmartRoute({
    route: work, policy, nowMs, reports: [primary, usage("claude", hours, remaining, short)],
  });
  expect(pick(59.9)).toMatchObject({ winner: { provider: "claude", tier: "secondary", reason: "expiring" } });
  for (const result of [pick(60), pick(70), pick(5, 48.01), pick(5, 12, 2)]) {
    expect(result).toMatchObject({ winner: { provider: "codex", tier: "primary" } });
  }
  const expiring = usage("claude", 4, 30);
  const input = { route: work, policy, nowMs, reports: [primary, expiring] };
  const weeklyOnly = { ...expiring, windows: expiring.windows.slice(0, 1) };
  for (const result of [
    resolveSmartRoute({ ...input, reports: [primary, weeklyOnly] }),
    resolveSmartRoute({ ...input, reports: [usage("codex", 36, 50), expiring] }),
    resolveSmartRoute({ ...input, route: { ...work, strategy: "priority" } }),
    resolveSmartRoute({ ...input, preferSameFamily: "openai" }),
    resolveSmartRoute({ ...input, policy: { ...policy, expiringMinRemainingPct: 30 } }),
    resolveSmartRoute({ ...input, policy: { ...policy, expiringWindowHours: 3 } }),
  ]) expect(result).toMatchObject({ winner: { provider: "codex" } });
  expect(resolveSmartRoute({ ...input, reports: [usage("codex", 120, 0), usage("claude", 4, 30, 65)] }))
    .toMatchObject({ winner: { provider: "claude", reason: "secondary_fallback" } });
});

test("secondary EDF uses the effective deadline and never reintroduces blocked peers or fallback", () => {
  const route = smartRouteConfigSchema.parse({
    ...work, candidates: [
      work.candidates[0], design.candidates[1], { ...design.candidates[0], tier: "secondary" },
      { provider: "codex-next", model: "gpt-6.3-astra", tier: "fallback" },
    ],
  });
  const pick = (short: number) => resolveSmartRoute({
    route, policy, nowMs, reports: [
      usage("codex", 120, 80), usage("antigravity", 20, 90),
      usage("claude", 8, 10, short), usage("codex-next", 1, 95),
    ],
  });
  expect(pick(10)).toMatchObject({ winner: { provider: "claude" } });
  expect(pick(60)).toMatchObject({ winner: { provider: "antigravity", reason: "expiring" } });
  const early = { ...policy.codexFast, earlyResetDeclaredAt: after(-1), earlyResetAt: after(2) };
  const input = {
    route: work, policy: { ...policy, codexFast: early }, nowMs,
    reports: [usage("codex", 120, 80), usage("claude", 4, 30)],
  };
  expect(resolveSmartRoute(input)).toMatchObject({ winner: { provider: "codex" } });
  expect(resolveSmartRoute({ ...input, reboundedAfterDeclaredAtByProvider: new Map([["codex", true]]) }))
    .toMatchObject({ winner: { provider: "claude" } });
});

test("promotion requires a healthy included subscription even under permissive fallback settings", () => {
  const primary = usage("codex", 120, 80);
  const secondary = usage("claude", 8, 40);
  const input = { route: work, policy, nowMs, reports: [primary, secondary] };
  const keepPrimary = (options: Partial<ResolveRouteInput>) =>
    expect(resolveSmartRoute({ ...input, ...options })).toMatchObject({ winner: { provider: "codex" } });
  for (const severity of ["minor", "major", "critical"] as const) {
    keepPrimary({ providerStatuses: { claude: {
      family: "claude", severity, observedAt: after(0), affectedComponents: [], summary: null, sourceUrl: "",
    } } });
  }
  keepPrimary({ disabledFamilies: ["claude"] });
  keepPrimary({ disabledProviders: new Set(["claude"]) });
  keepPrimary({ route: { ...work, candidates: [work.candidates[0]!, { ...work.candidates[1]!, enabled: false }] } });
  keepPrimary({ providerControls: parseSmartRouterConfig({ providerControls: { claude: { paused: true } } }).providerControls });
  keepPrimary({ cooldowns: [{ provider: "claude", reason: "limit", setAt: after(-1), untilIso: after(1) }] });
  keepPrimary({ reports: [primary, { ...secondary, status: "unavailable" }] });
  keepPrimary({ reports: [primary, { ...secondary, windows: [secondary.windows[0]!,
    { ...secondary.windows[1]!, resetsAt: after(-1) }] }] });
  keepPrimary({ reports: [primary, { ...secondary, windows: [secondary.windows[0]!,
    { ...secondary.windows[1]!, id: "hourly", durationSeconds: 3_600 }] }] });
  keepPrimary({ reports: [primary, { ...secondary, planLabel: "Free" }], policy: { ...policy, excludeFreePlans: false } });
  keepPrimary({ reports: [primary, { ...secondary, billingHint: "metered" }],
    policy: { ...policy, exhaustionBehavior: "allow_fallback_tier" } });
  keepPrimary({ catalog: [{ id: "claude", models: [{ id: "other" }] }] });
  keepPrimary({ route: { ...work, candidates: [work.candidates[0]!, { ...work.candidates[1]!, tier: "fallback" }] } });
});

test("Codex early reset can promote included quota but cannot override strict billing", () => {
  const route = smartRouteConfigSchema.parse({
    ...work, candidates: [{ ...work.candidates[1], tier: "primary" }, { ...work.candidates[0], tier: "secondary" }],
  });
  const input = {
    route, nowMs, strictNoCreditsBurn: true, reports: [usage("claude", 120, 40), usage("codex", 100, 40)],
    policy: { ...policy, codexFast: { ...policy.codexFast, earlyResetDeclaredAt: after(-1), earlyResetAt: after(4) } },
  };
  expect(resolveSmartRoute(input)).toMatchObject({ winner: { provider: "codex", reason: "expiring" } });
  expect(resolveSmartRoute({ ...input, policy: { ...input.policy, expiringWindowHours: 3 } }))
    .toMatchObject({ winner: { provider: "claude" } });
  expect(resolveSmartRoute({ ...input, providerControls: parseSmartRouterConfig({
    providerControls: { codex: { allowCreditsBurn: true } },
  }).providerControls })).toMatchObject({ winner: { provider: "claude" } });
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

test("default design strategy retains the dedicated Opus pool before considering another model", () => {
  const route = smartRouteConfigSchema.parse({ ...design, strategy: undefined });
  const pick = (nativeHours: number, hostedHours: number, short: number, gemini = false) => {
    const hosted = usage("antigravity", hostedHours, 80, short);
    if (gemini) hosted.windows.push(...usage("antigravity", 1, 90).windows.map(w =>
      ({ ...w, id: w.id.replace("3p-", "gemini-") })));
    return resolveSmartRoute({ route, policy, nowMs, reports: [usage("claude", nativeHours, 20), hosted] });
  };
  for (const result of [pick(47, 10, 10), pick(120, 80, 10), pick(120, 10, 65, true)]) {
    expect(result).toMatchObject({ winner: { provider: "antigravity", model: "claude-opus-5-5" } });
  }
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
