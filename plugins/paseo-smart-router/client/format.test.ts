import { describe, expect, test } from "bun:test";
import type { TrackedAutoResumeEntry } from "../shared/auto-resume";
import type { TrackedErrorRetryEntry } from "../shared/error-retry";
import { routeProvenanceSchema } from "../shared/route-metadata";
import { formatMoment, formatResetIn, resolvePillPresentation } from "./format";
import { compareRecoveryUrgency, mergeRecoveryEntries } from "./recovery-model";
import { tint } from "./theme";

const NOW = Date.parse("2026-12-14T10:00:00.000Z");

const quotaEntry: TrackedAutoResumeEntry = {
  agentId: "agent-1",
  workspaceId: "ws-1",
  title: "Session",
  state: {
    jobId: "quota-job",
    mode: "wait",
    provider: "claude",
    model: "opus",
    windowId: "five_hour",
    windowLabel: "5h",
    reasonMessage: "limit reached",
    stoppedAt: new Date(NOW - 60_000).toISOString(),
    dueAt: new Date(NOW + 42 * 60_000).toISOString(),
    resetAt: null,
    baseline: null,
    attempts: 0,
    maxAttempts: 3,
    verifyChecks: 0,
    lastSentAt: null,
    status: "waiting",
    statusNote: null,
    delegatedBot: null,
  },
};

const retryEntry: TrackedErrorRetryEntry = {
  agentId: "agent-1",
  workspaceId: "ws-1",
  title: "Session",
  state: {
    jobId: "retry-job",
    provider: "codex",
    model: "gpt-5",
    category: "transport_disconnect",
    reasonMessage: "socket hang up",
    stoppedAt: new Date(NOW - 5_000).toISOString(),
    dueAt: new Date(NOW + 14_000).toISOString(),
    baseline: null,
    attempts: 0,
    maxAttempts: 2,
    lastSentAt: null,
    status: "waiting",
    statusNote: null,
    history: [],
  },
};

const provenance = routeProvenanceSchema.parse({
  routeId: "feature",
  routeName: "Feature",
  decidedAt: new Date(NOW - 3_600_000).toISOString(),
  provider: "codex",
  model: "gpt-5",
  reason: "expiring",
  reasonSummary: "临近重置优先",
});

describe("resolvePillPresentation", () => {
  test("an active error retry outranks a quota wait and the route", () => {
    const [recovery] = mergeRecoveryEntries([quotaEntry], [retryEntry]);
    const pill = resolvePillPresentation({ recovery: recovery!, provenance, nowMs: NOW });
    expect(pill?.kind).toBe("error-retry");
    expect(pill?.label).toBe("自动重试 1/2 · 14s");
  });

  test("a quota wait shows its countdown", () => {
    const [recovery] = mergeRecoveryEntries([quotaEntry], []);
    const pill = resolvePillPresentation({ recovery: recovery!, provenance, nowMs: NOW });
    expect(pill?.kind).toBe("quota");
    expect(pill?.label).toBe("等重置 42m");
  });

  test("a routed session without recovery shows its route, flagging mid-session switches", () => {
    expect(resolvePillPresentation({ recovery: null, provenance, nowMs: NOW })?.label).toBe(
      "路由 · Feature",
    );
    const switched = {
      ...provenance,
      switches: [
        {
          at: new Date(NOW).toISOString(),
          fromProvider: "codex",
          fromModel: "gpt-5",
          toProvider: "claude",
          toModel: "opus",
          reason: "quota",
          trigger: "quota_failover" as const,
        },
      ],
    };
    expect(resolvePillPresentation({ recovery: null, provenance: switched, nowMs: NOW })?.label).toBe(
      "路由 · Feature · 已切模",
    );
  });

  test("an unrouted session without recovery shows nothing", () => {
    expect(resolvePillPresentation({ recovery: null, provenance: null, nowMs: NOW })).toBeNull();
  });
});

describe("recovery ordering", () => {
  test("error retries sort before quota waits across agents", () => {
    const entries = mergeRecoveryEntries(
      [{ ...quotaEntry, agentId: "agent-2" }],
      [retryEntry],
    ).sort(compareRecoveryUrgency);
    expect(entries.map((entry) => entry.kind)).toEqual(["error-retry", "quota"]);
  });
});

describe("time formatting", () => {
  test("formatMoment distinguishes today, yesterday, and older days", () => {
    const local = new Date(2026, 11, 14, 15, 30).getTime();
    expect(formatMoment(new Date(2026, 11, 14, 9, 5).toISOString(), local)).toBe("09:05");
    expect(formatMoment(new Date(2026, 11, 13, 23, 59).toISOString(), local)).toBe("昨天 23:59");
    expect(formatMoment(new Date(2026, 11, 3, 8, 0).toISOString(), local)).toBe("12-03 08:00");
  });

  test("formatResetIn scales units", () => {
    expect(formatResetIn(new Date(NOW + 30 * 60_000).toISOString(), NOW)).toBe("30 分钟后重置");
    expect(formatResetIn(new Date(NOW + 90 * 60_000).toISOString(), NOW)).toBe("1.5 小时后重置");
    expect(formatResetIn(new Date(NOW + 3 * 86_400_000).toISOString(), NOW)).toBe("3 天后重置");
  });
});

describe("tint", () => {
  test("washes hex and rgb colors and falls back for anything else", () => {
    expect(tint("#3366ff", 0.2, "x")).toBe("rgba(51, 102, 255, 0.2)");
    expect(tint("#fff", 0.1, "x")).toBe("rgba(255, 255, 255, 0.1)");
    expect(tint("rgb(10, 20, 30)", 0.5, "x")).toBe("rgba(10, 20, 30, 0.5)");
    expect(tint("hsl(10 20% 30%)", 0.5, "fallback")).toBe("fallback");
  });
});
