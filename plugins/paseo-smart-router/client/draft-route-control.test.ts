import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DecisionLogStore } from "../server/decision-log";
import { buildRouterPreview, findRouteForModel, handleAgentCreateBefore } from "../server/route-hook";
import { SmartRouterUsageCache } from "../server/usage-cache";
import {
  SMART_ROUTER_DRAFT_OVERRIDE_METADATA_KEY,
  SMART_ROUTER_ROUTE_METADATA_KEY,
  parseDraftRouteOverride,
  parseRouteProvenance,
} from "../shared/route-metadata";
import type { RouterPreviewOutput } from "../shared/rpc";
import { parseSmartRouterConfig } from "../shared/settings";
import type { NormalizedUsageReport } from "../shared/usage-types";
import {
  findPreviewRoute,
  resolveDraftRouteControl,
  shouldDropDraftOverride,
  type DraftOverridePin,
  type DraftRouteControlView,
} from "./draft-route-control";

const NOW = Date.parse("2026-12-14T12:00:00Z");
const HOUR = 3_600_000;

const config = parseSmartRouterConfig({
  routes: [
    {
      id: "coding",
      name: "Coding Route",
      candidates: [
        { provider: "codex", model: "gpt-5.5", tier: "primary" },
        { provider: "claude", model: "claude-opus-4-7", tier: "primary" },
        { provider: "antigravity", model: "gemini-3-pro", tier: "secondary" },
        { provider: "claude", model: "claude-sonnet-4-6", tier: "secondary", enabled: false },
        { provider: "pi", model: "claude-opus-4-7", tier: "fallback" },
      ],
    },
    {
      id: "review",
      name: "Review",
      candidates: [
        { provider: "claude", model: "claude-opus-4-7", tier: "primary" },
        { provider: "codex", model: "gpt-5.5", tier: "secondary" },
      ],
    },
  ],
});

const reports: NormalizedUsageReport[] = [
  {
    sourceId: "codex",
    status: "available",
    planLabel: "prolite",
    windows: [
      {
        id: "weekly",
        label: "Weekly",
        usedPct: 38,
        remainingPct: 62,
        resetsAt: new Date(NOW + 72 * HOUR).toISOString(),
        durationSeconds: 604_800,
      },
    ],
    balances: [],
  },
  {
    sourceId: "claude",
    status: "available",
    planLabel: "max",
    windows: [
      {
        id: "seven_day",
        label: "Weekly",
        usedPct: 50,
        remainingPct: 50,
        resetsAt: new Date(NOW + 120 * HOUR).toISOString(),
        durationSeconds: 604_800,
      },
      {
        id: "five_hour",
        label: "5h",
        usedPct: 99,
        remainingPct: 1,
        resetsAt: new Date(NOW + 2 * HOUR).toISOString(),
        durationSeconds: 18_000,
      },
    ],
    balances: [],
  },
];

const fakePaseo = {
  providers: {
    snapshot: async () => ({
      providers: [
        { provider: "codex", label: "Codex", available: true, models: [{ id: "gpt-5.5", label: "GPT-5.5" }] },
        {
          provider: "claude",
          label: "Claude",
          available: true,
          models: [
            { id: "claude-opus-4-7", label: "Claude Opus 4.7" },
            { id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6" },
          ],
        },
        { provider: "pi", label: "Pi", available: true, models: [{ id: "claude-opus-4-7", label: "Claude Opus 4.7" }] },
      ],
    }),
  },
};

let dir: string;
let cache: SmartRouterUsageCache;
let log: DecisionLogStore;
let preview: RouterPreviewOutput;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "smart-router-draft-"));
  cache = new SmartRouterUsageCache({
    statePath: join(dir, "state.json"),
    homeOverride: dir,
    now: () => NOW,
    probeUsage: async () => reports,
    readDisabledProviders: async () => new Set<string>(),
    readProviderMetaResult: async () => ({ readError: false, meta: [] }),
    probeExtendedProfiles: async () => [],
  });
  log = new DecisionLogStore(join(dir, "decisions.json"));
  preview = await buildRouterPreview({
    paseo: fakePaseo as never,
    config,
    usageCache: cache,
    decisionLog: log,
    now: () => NOW,
  });
});

afterAll(async () => {
  cache.dispose();
  await log.list(); // Creation enqueues decision writes without waiting for disk.
  await rm(dir, { recursive: true, force: true });
});

function view(modelId: string | null, override: DraftOverridePin | null = null): DraftRouteControlView {
  return resolveDraftRouteControl({
    status: "ready",
    preview,
    modelId,
    override: parseDraftRouteOverride(override),
    nowMs: NOW,
  });
}

function selected(control: DraftRouteControlView) {
  return control.choices.find((choice) => choice.value === control.value)!;
}

function pinFor(control: DraftRouteControlView, label: string): DraftOverridePin {
  const choice = control.choices.find((item) => item.label === label);
  if (choice?.intent.kind !== "pin") throw new Error(`no pin choice labelled ${label}`);
  return choice.intent.pin;
}

async function createWith(routeId: string, metadata: Record<string, unknown>) {
  const result = await handleAgentCreateBefore(
    {
      request: {
        config: { provider: "smart-router" as never, cwd: "/tmp/proj", model: routeId },
        metadata: metadata as never,
        workspaceId: "ws-1",
      },
    },
    { paseo: fakePaseo as never, getConfig: () => config, usageCache: cache, decisionLog: log, now: () => NOW },
  );
  return {
    provider: result!.config.provider as string,
    model: result!.config.model,
    reason: parseRouteProvenance(result!.metadata?.[SMART_ROUTER_ROUTE_METADATA_KEY])?.reason,
  };
}

describe("draft route control against the live create hook", () => {
  test("offers a pin for exactly the candidates the server will honor", async () => {
    const control = view("coding");
    const route = config.routes[0]!;
    for (const [index, candidate] of route.candidates.entries()) {
      const pin: DraftOverridePin = {
        routeId: route.id,
        candidateIndex: index,
        provider: candidate.provider,
        model: candidate.model,
      };
      const created = await createWith(route.id, { [SMART_ROUTER_DRAFT_OVERRIDE_METADATA_KEY]: pin });
      const honored =
        created.reason === "manual_override" &&
        created.provider === candidate.provider &&
        created.model === candidate.model;
      const offered = control.choices.some(
        (choice) => choice.intent.kind === "pin" && choice.intent.pin.candidateIndex === index,
      );
      expect({ index, offered }).toEqual({ index, offered: honored });
    }
  });

  test("a pinned candidate round-trips to the session it creates and shows as the selection", async () => {
    const pin = pinFor(view("coding"), "改用 Claude Opus 4.7 · Claude");
    expect(parseDraftRouteOverride(pin)).toEqual(pin);

    const pinned = view("coding", pin);
    expect(pinned.icon).toBe("Pin");
    expect(pinned.tone).toBe("accent");
    expect(selected(pinned).label).toBe("改用 Claude Opus 4.7 · Claude");
    expect(pinned.choices[0]!.label).toBe("恢复自动（GPT-5.5）");

    const created = await createWith("coding", { [SMART_ROUTER_DRAFT_OVERRIDE_METADATA_KEY]: pin });
    expect(created).toEqual({ provider: "claude", model: "claude-opus-4-7", reason: "manual_override" });
  });

  test("a pin the server will drop reads as unavailable, never as a silent automatic pick", async () => {
    const pin: DraftOverridePin = {
      routeId: "coding",
      candidateIndex: 2,
      provider: "antigravity",
      model: "gemini-3-pro",
    };
    const control = view("coding", pin);
    expect(control.icon).toBe("TriangleAlert");
    expect(control.tone).toBe("warning");
    expect(selected(control).label).toContain("已失效");
    expect(selected(control).intent.kind).toBe("keep");

    const created = await createWith("coding", { [SMART_ROUTER_DRAFT_OVERRIDE_METADATA_KEY]: pin });
    expect(created.reason).not.toBe("manual_override");
  });

  test("resolves the same route as the server for every way a draft names it", () => {
    for (const modelId of [null, "", "default", "coding", "CODING", "review", "Coding Route", "missing"]) {
      expect(findPreviewRoute(preview.routes, modelId)?.routeId ?? null).toBe(
        findRouteForModel(config, modelId)?.id ?? null,
      );
    }
  });
});

describe("draft route control presentation", () => {
  test("automatic choice leads, names the live winner and its headroom, and is selected by default", () => {
    const control = view("coding");
    expect(control.value).toBe(control.choices[0]!.value);
    expect(control.icon).toBe("GitBranch");
    expect(control.tone).toBe("muted");
    expect(control.choices[0]!.label).toBe("自动 · 周余 62%");
    expect(control.choices[0]!.description).toStartWith("GPT-5.5 · ");
    const refresh = control.choices.find((choice) => choice.intent.kind === "refresh");
    expect(refresh?.label).toBe("↻ 刷新实时配额");
  });

  test("candidates list in tier order with live health, compact quotas, and short provider labels", () => {
    const labels = view("coding")
      .choices.filter((choice) => choice.intent.kind === "pin")
      .map((choice) => `${choice.label} | ${choice.description}`);
    expect(labels).toHaveLength(3);
    expect(labels[0]).toStartWith("改用 GPT-5.5 | 主力 · 周62%");
    expect(labels[1]).toStartWith("改用 Claude Opus 4.7 · Claude | 主力 · 5h 已满");
    expect(labels[2]).toStartWith("改用 Claude Opus 4.7 · Pi | 兜底 · 无配额读数");
    expect(labels.join("\n")).not.toContain("Gemini");
    expect(labels.join("\n")).not.toContain("Sonnet");

    // Verify verbose Antigravity catalog name is shortened to "Antigravity" (no mid-word clipping).
    const agyPreview: RouterPreviewOutput = {
      ...preview,
      providers: [
        ...preview.providers,
        {
          id: "better-paseo-antigravity",
          label: "Better Paseo Antigravity",
          available: true,
          disabled: false,
          models: [{ id: "gemini-4-neon", label: "Gemini 4 Neon" }],
          modes: [],
          thinkingOptions: [],
        },
      ],
      routes: [
        {
          routeId: "feature",
          routeName: "Feature",
          strategy: "expiring",
          ok: true,
          error: null,
          winner: {
            provider: "better-paseo-antigravity",
            model: "gemini-4-neon",
            modeId: "full-access",
            thinkingOptionId: "xhigh",
            serviceTier: null,
            codexFastReason: null,
            tier: "primary",
            reason: "burn_urgency",
            reasonSummary: "余量消耗最急",
            quotaSummary: "周余 81% / 4.9 天 · 5h 余 93%",
          },
          candidates: [
            {
              provider: "better-paseo-antigravity",
              model: "gemini-4-neon",
              modeId: "full-access",
              thinkingOptionId: "xhigh",
              tier: "primary",
              status: "healthy",
              quotaSummary: "周余 81% / 4.9 天 · 5h 余 93%",
              weeklyRemainingPct: 81,
              weeklyResetsAt: null,
              sessionRemainingPct: 93,
              hoursToReset: 117.6,
              burnUrgency: 0.69,
            },
          ],
        },
      ],
    };
    const agyControl = resolveDraftRouteControl({
      status: "ready",
      preview: agyPreview,
      modelId: "feature",
      override: null,
      nowMs: NOW,
    });
    const agyCandidate = agyControl.choices.find((choice) => choice.intent.kind === "pin")!;
    expect(agyCandidate.description).toBe("主力 · 周81%/4.9天 · 5h 93% · Antigravity");
    expect(agyCandidate.description).not.toContain("Better Paseo");
  });

  test("a degraded automatic pick says so at a glance instead of showing headroom", () => {
    const control = view("review");
    expect(control.choices[0]!.label).toBe("自动 · 降级到备选");
    expect(control.choices[0]!.description).toStartWith("GPT-5.5");
  });

  test("a pin made on another route leaves this route automatic", () => {
    const pin = pinFor(view("coding"), "改用 GPT-5.5");
    expect(view("review", pin).value).toBe("auto");
  });

  test("the selection is always one of the offered choices", () => {
    const pin: DraftOverridePin = { routeId: "coding", candidateIndex: 0, provider: "codex", model: "gpt-5.5" };
    const emptyPreview: RouterPreviewOutput = { ...preview, routes: [] };
    const controls = [
      resolveDraftRouteControl({ status: "loading", preview: null, modelId: "coding", override: null, nowMs: NOW }),
      resolveDraftRouteControl({ status: "loading", preview: null, modelId: "coding", override: pin, nowMs: NOW }),
      resolveDraftRouteControl({ status: "error", preview: null, modelId: "coding", override: pin, nowMs: NOW }),
      resolveDraftRouteControl({ status: "ready", preview: emptyPreview, modelId: null, override: pin, nowMs: NOW }),
      view("missing", pin),
      view("coding", pin),
      view("coding", { ...pin, candidateIndex: 3, provider: "claude", model: "claude-sonnet-4-6" }),
    ];
    for (const control of controls) {
      expect(control.choices.map((choice) => choice.value)).toContain(control.value);
    }
  });
});

describe("shouldDropDraftOverride", () => {
  const pin = parseDraftRouteOverride({ routeId: "coding", candidateIndex: 0, provider: "codex", model: "gpt-5.5" });

  test("drops a pin once the draft leaves the router, and only then", () => {
    expect(shouldDropDraftOverride({ context: "draft", provider: "claude", override: pin })).toBe(true);
    expect(shouldDropDraftOverride({ context: "new-workspace", provider: "codex", override: pin })).toBe(true);
    expect(shouldDropDraftOverride({ context: "draft", provider: "smart-router", override: pin })).toBe(false);
    expect(shouldDropDraftOverride({ context: "draft", provider: null, override: pin })).toBe(false);
    expect(shouldDropDraftOverride({ context: "agent", provider: "claude", override: pin })).toBe(false);
    expect(shouldDropDraftOverride({ context: "draft", provider: "claude", override: null })).toBe(false);
  });
});
