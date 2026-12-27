import { describe, expect, test } from "bun:test";
import {
  ANTHROPIC_STATUS_COMPONENTS_URL,
  GOOGLE_GEMINI_PRODUCT_ID,
  GOOGLE_WORKSPACE_INCIDENTS_URL,
  OPENAI_STATUS_PROXY_URL,
  parseAnthropicComponentsStatus,
  parseGoogleWorkspaceIncidentsStatus,
  parseOpenAiIncidentIoStatus,
  type ProviderServiceStatus,
} from "../shared/provider-status";
import { resolveSmartRoute } from "../shared/routing-engine";
import {
  routingPolicySchema,
  smartRouteConfigSchema,
  smartRouterSettingsSchema,
} from "../shared/settings";
import type { NormalizedUsageReport } from "../shared/usage-types";
import { ProviderStatusCollector } from "./provider-status";

const NOW = Date.parse("2026-12-27T04:00:00.000Z");
const NOW_ISO = new Date(NOW).toISOString();

function healthyReport(sourceId: string, weeklyRemPct: number, hoursLeft = 40): NormalizedUsageReport {
  return {
    sourceId,
    status: "available",
    planLabel: "Pro",
    observedAt: NOW_ISO,
    windows: [
      {
        id: "weekly",
        label: "Weekly",
        usedPct: 100 - weeklyRemPct,
        remainingPct: weeklyRemPct,
        resetsAt: new Date(NOW + hoursLeft * 3_600_000).toISOString(),
        durationSeconds: 7 * 86_400,
      },
      {
        id: "five_hour",
        label: "5h",
        usedPct: 10,
        remainingPct: 90,
        resetsAt: new Date(NOW + 4 * 3_600_000).toISOString(),
        durationSeconds: 5 * 3_600,
      },
    ],
    balances: [],
  };
}

describe("component-scoped official status parsers", () => {
  test("OpenAI parser tracks Codex + core APIs while ignoring ChatGPT / Codex in ChatGPT Desktop", () => {
    const payload = {
      summary: {
        structure: {
          items: [
            {
              group: {
                name: "ChatGPT",
                components: [
                  { component_id: "c_chatgpt_codex", name: "Codex in ChatGPT Desktop" },
                  { component_id: "c_chatgpt_web", name: "Conversations" },
                ],
              },
            },
            {
              group: {
                name: "Codex",
                components: [
                  { component_id: "c_codex_cli", name: "CLI" },
                  { component_id: "c_codex_api", name: "Codex API" },
                ],
              },
            },
            {
              group: {
                name: "APIs",
                components: [
                  { component_id: "c_api_resp", name: "Responses" },
                  { component_id: "c_api_images", name: "Images" },
                ],
              },
            },
          ],
        },
        affected_components: [
          { component_id: "c_chatgpt_codex", status: "full_outage" },
          { component_id: "c_api_images", status: "full_outage" },
        ],
        ongoing_incidents: [],
      },
    };
    const operational = parseOpenAiIncidentIoStatus(payload, NOW_ISO);
    expect(operational?.severity).toBe("operational");
    expect(operational?.affectedComponents).toEqual([]);

    const majorPayload = {
      summary: {
        ...payload.summary,
        affected_components: [{ component_id: "c_codex_cli", status: "full_outage" }],
        ongoing_incidents: [
          {
            name: "Elevated errors in Codex CLI",
            affected_components: [{ component_id: "c_codex_cli" }],
          },
        ],
      },
    };
    const major = parseOpenAiIncidentIoStatus(majorPayload, NOW_ISO);
    expect(major?.severity).toBe("major");
    expect(major?.affectedComponents).toEqual(["CLI"]);
    expect(major?.summary).toBe("Elevated errors in Codex CLI");

    // Unknown/drifted schema returns null (fail silent).
    expect(parseOpenAiIncidentIoStatus({ unexpected: true }, NOW_ISO)).toBeNull();
  });

  test("Anthropic parser tracks Claude Code & Claude API only and ignores claude.ai / Bedrock / Foundry", () => {
    const payload = {
      components: [
        { name: "claude.ai", status: "major_outage" },
        { name: "Claude on AWS Bedrock", status: "major_outage" },
        { name: "Claude Code", status: "operational" },
        { name: "Claude API (api.anthropic.com)", status: "degraded_performance" },
      ],
    };
    const minor = parseAnthropicComponentsStatus(payload, NOW_ISO);
    expect(minor?.severity).toBe("minor");
    expect(minor?.affectedComponents).toEqual(["Claude API"]);

    const major = parseAnthropicComponentsStatus(
      {
        components: [
          { name: "Claude Code", status: "major_outage" },
          { name: "Claude API (api.anthropic.com)", status: "operational" },
        ],
      },
      NOW_ISO,
    );
    expect(major?.severity).toBe("major");
    expect(major?.affectedComponents).toEqual(["Claude Code"]);
    expect(parseAnthropicComponentsStatus({ components: [{ name: "claude.ai", status: "major_outage" }] }, NOW_ISO)).toBeNull();
    // Malformed/null component status fails silent instead of overwriting an active outage as operational.
    expect(
      parseAnthropicComponentsStatus({ components: [{ name: "Claude Code", status: null }] }, NOW_ISO),
    ).toBeNull();
  });

  test("Google Workspace parser tracks active Gemini product incidents only and ignores ended or unrelated products", () => {
    const incidents = [
      {
        id: "inc-ended-1",
        end: "2026-12-26T12:00:00Z",
        status_impact: "SERVICE_OUTAGE",
        severity: "high",
        affected_products: [{ id: GOOGLE_GEMINI_PRODUCT_ID, title: "Gemini" }],
      },
      {
        id: "inc-other-2",
        status_impact: "SERVICE_OUTAGE",
        severity: "high",
        affected_products: [{ id: "otherProductId123", title: "Gmail" }],
        currently_affected_products: [{ id: "otherProductId123", title: "Gmail" }],
      },
    ];
    expect(parseGoogleWorkspaceIncidentsStatus(incidents, NOW_ISO)?.severity).toBe("operational");
    expect(parseGoogleWorkspaceIncidentsStatus([{}], NOW_ISO)).toBeNull();

    const activeOutage = [
      ...incidents,
      {
        id: "inc-gemini-3",
        status_impact: "SERVICE_OUTAGE",
        severity: "high",
        affected_products: [{ id: GOOGLE_GEMINI_PRODUCT_ID, title: "Gemini" }],
        currently_affected_products: [{ id: GOOGLE_GEMINI_PRODUCT_ID, title: "Gemini" }],
        most_recent_update: { text: "**Summary**\nUsers are experiencing Gemini service errors." },
      },
    ];
    const parsed = parseGoogleWorkspaceIncidentsStatus(activeOutage, NOW_ISO);
    expect(parsed?.severity).toBe("major");
    expect(parsed?.affectedComponents).toEqual(["Gemini"]);
    expect(parsed?.summary).toContain("Users are experiencing Gemini service errors.");
  });
});

describe("ProviderStatusCollector staleness & fail-silent guarantees", () => {
  test("failed fetch never extends TTL and cached entry expires cleanly after staleMs", async () => {
    let nowMs = NOW;
    let shouldFail = false;
    const collector = new ProviderStatusCollector({
      getConfig: () => smartRouterSettingsSchema.parse({}),
      now: () => nowMs,
      staleMs: 15 * 60_000,
      fetchImpl: (async (input: string | URL | Request) => {
        if (shouldFail) throw new Error("network down");
        const url = String(input);
        if (url === OPENAI_STATUS_PROXY_URL) {
          return new Response(
            JSON.stringify({
              summary: {
                structure: {
                  items: [{ group: { name: "Codex", components: [{ component_id: "c1", name: "CLI" }] } }],
                },
                affected_components: [{ component_id: "c1", status: "full_outage" }],
              },
            }),
            { status: 200 },
          );
        }
        if (url === ANTHROPIC_STATUS_COMPONENTS_URL) {
          return new Response(JSON.stringify({ components: [{ name: "Claude Code", status: "operational" }] }), {
            status: 200,
          });
        }
        if (url === GOOGLE_WORKSPACE_INCIDENTS_URL) {
          return new Response(JSON.stringify([]), { status: 200 });
        }
        return new Response("not found", { status: 404 });
      }) as typeof fetch,
    });

    await collector.refresh({ force: true });
    expect(collector.peekFreshStatuses(nowMs).codex?.severity).toBe("major");

    // Advance 10m with failing fetch -> old reading still < 15m so still visible, observedAt unchanged.
    shouldFail = true;
    nowMs += 10 * 60_000;
    await collector.refresh({ force: true });
    expect(collector.peekFreshStatuses(nowMs).codex?.observedAt).toBe(NOW_ISO);

    // Advance past 15m -> stale reading expires silently despite failed refresh attempt.
    nowMs += 6 * 60_000;
    expect(collector.peekFreshStatuses(nowMs).codex).toBeUndefined();
    collector.dispose();
  });
});

describe("routing soft-demotion on official major outage", () => {
  const policy = routingPolicySchema.parse({});
  const route = smartRouteConfigSchema.parse({
    id: "feature",
    name: "Feature",
    strategy: "priority",
    candidates: [
      { provider: "codex", model: "gpt-5", tier: "primary" },
      { provider: "claude", model: "claude-opus-4-6", tier: "secondary" },
    ],
  });

  const codexMinor: ProviderServiceStatus = {
    family: "codex",
    severity: "minor",
    affectedComponents: ["CLI"],
    summary: "Minor latency",
    observedAt: NOW_ISO,
    sourceUrl: "https://status.openai.com",
  };
  const codexMajor: ProviderServiceStatus = {
    family: "codex",
    severity: "major",
    affectedComponents: ["CLI"],
    summary: "Codex CLI outage",
    observedAt: NOW_ISO,
    sourceUrl: "https://status.openai.com",
  };
  const claudeMajor: ProviderServiceStatus = {
    family: "claude",
    severity: "major",
    affectedComponents: ["Claude Code"],
    summary: "Claude Code outage",
    observedAt: NOW_ISO,
    sourceUrl: "https://status.claude.com",
  };

  test("minor degradation warns without altering the route winner", () => {
    const res = resolveSmartRoute({
      route,
      policy,
      reports: [healthyReport("codex", 60), healthyReport("claude", 60)],
      providerStatuses: { codex: codexMinor },
      nowMs: NOW,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.winner.provider).toBe("codex");
    expect(res.warning).toContain("轻微降级");
  });

  test("major outage soft-demotes primary behind healthy secondary without marking primary unhealthy or leaking to usage_unknown/metered", () => {
    const res = resolveSmartRoute({
      route,
      policy,
      reports: [healthyReport("codex", 60), healthyReport("claude", 60)],
      providerStatuses: { codex: codexMajor },
      nowMs: NOW,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.winner.provider).toBe("claude");
    expect(res.winner.reasonSummary).toContain("官方重大故障");
    expect(res.evaluations[0]!.status).toBe("healthy");
    expect(res.evaluations[0]!.demotedByServiceOutage).toBe(true);

    // If secondary is usage_unknown (not verified healthy), NEVER leak from major-outage primary to usage_unknown!
    const noLeakToUnknown = resolveSmartRoute({
      route,
      policy,
      reports: [healthyReport("codex", 60)],
      providerStatuses: { codex: codexMajor },
      nowMs: NOW,
    });
    expect(noLeakToUnknown.ok).toBe(true);
    if (!noLeakToUnknown.ok) return;
    expect(noLeakToUnknown.winner.provider).toBe("codex");
    expect(noLeakToUnknown.warning).toContain("所有健康订阅均存在官方重大故障");

    // Intermediate secondary `usage_unknown` must NOT hijack deferral targeting healthy fallback.
    const threeTierRoute = smartRouteConfigSchema.parse({
      id: "feature-3",
      name: "Feature 3",
      strategy: "priority",
      candidates: [
        { provider: "codex", model: "gpt-5", tier: "primary" },
        { provider: "pi", model: "pi-model", tier: "secondary" },
        { provider: "claude", model: "claude-opus-4-6", tier: "fallback" },
      ],
    });
    const skipMidUnknown = resolveSmartRoute({
      route: threeTierRoute,
      policy,
      reports: [healthyReport("codex", 60), healthyReport("claude", 60)],
      providerStatuses: { codex: codexMajor },
      nowMs: NOW,
    });
    expect(skipMidUnknown.ok).toBe(true);
    if (!skipMidUnknown.ok) return;
    expect(skipMidUnknown.winner.provider).toBe("claude");
  });

  test("all-outage route falls back to primary with warning instead of failing closed", () => {
    const res = resolveSmartRoute({
      route,
      policy,
      reports: [healthyReport("codex", 60), healthyReport("claude", 60)],
      providerStatuses: { codex: codexMajor, claude: claudeMajor },
      nowMs: NOW,
      requireHealthy: true,
      strictNoCreditsBurn: true,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.winner.provider).toBe("codex");
    expect(res.warning).toContain("兜底启动");
  });

  test("Design cross-tier Opus EDF never resurrects a major-outage peer over a healthy non-outage Opus carrier", () => {
    const designRoute = smartRouteConfigSchema.parse({
      id: "design",
      name: "Design",
      strategy: "expiring",
      candidates: [
        { provider: "claude", model: "claude-opus-4-6", tier: "primary" },
        { provider: "better-paseo-antigravity", model: "claude-opus-4-6", tier: "secondary" },
      ],
    });
    const agyUrgent: NormalizedUsageReport = {
      sourceId: "better-paseo-antigravity",
      status: "available",
      planLabel: "Ultra",
      observedAt: NOW_ISO,
      windows: [
        {
          id: "3p-weekly",
          label: "3P Weekly",
          usedPct: 10,
          remainingPct: 90,
          resetsAt: new Date(NOW + 4 * 3_600_000).toISOString(),
          durationSeconds: 7 * 86_400,
        },
        {
          id: "3p-5h",
          label: "3P 5h",
          usedPct: 5,
          remainingPct: 95,
          resetsAt: new Date(NOW + 4 * 3_600_000).toISOString(),
          durationSeconds: 5 * 3_600,
        },
      ],
      balances: [],
    };
    const googleMajor: ProviderServiceStatus = {
      family: "google",
      severity: "major",
      affectedComponents: ["Gemini"],
      summary: "Google service outage",
      observedAt: NOW_ISO,
      sourceUrl: "https://www.google.com/appsstatus/dashboard/products/npdyhgECDJ6tB66MxXyo/history",
    };

    const res = resolveSmartRoute({
      route: designRoute,
      policy,
      reports: [healthyReport("claude", 40, 100), agyUrgent],
      providerStatuses: { google: googleMajor },
      nowMs: NOW,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.winner.provider).toBe("claude");
  });
});
