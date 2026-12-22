import { describe, expect, test } from "bun:test";
import type { TrackedAutoResumeEntry } from "../shared/auto-resume";
import type { TrackedErrorRetryEntry } from "../shared/error-retry";
import { smartRouterSettingsSchema } from "../shared/settings";
import {
  accountLifecycleBadge,
  cleanProviderDisplayName,
  formatAccountSlotName,
  formatMoment,
  formatResetIn,
  formatRouteFailoverNote,
  resolvePillPresentation,
  summarizePolicy,
} from "./format";
import { compareRecoveryUrgency, mergeRecoveryEntries, recoveryHeadline } from "./recovery-model";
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

describe("resolvePillPresentation", () => {
  test("an active error retry outranks a quota wait", () => {
    const [recovery] = mergeRecoveryEntries([quotaEntry], [retryEntry]);
    const pill = resolvePillPresentation({ recovery: recovery!, nowMs: NOW });
    expect(pill?.kind).toBe("error-retry");
    expect(pill?.label).toBe("自动重试 1/2 · 14s");
  });

  test("a quota wait shows its countdown", () => {
    const [recovery] = mergeRecoveryEntries([quotaEntry], []);
    const pill = resolvePillPresentation({ recovery: recovery!, nowMs: NOW });
    expect(pill?.kind).toBe("quota");
    expect(pill?.label).toBe("等重置 42m");
  });

  test("returns null when no recovery is active (zero resting route pill)", () => {
    expect(resolvePillPresentation({ recovery: null, nowMs: NOW })).toBeNull();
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

describe("clean account display names and unified lifecycle badges", () => {
  test("strips raw better-paseo-antigravity- prefixes and avoids repeating family names", () => {
    expect(cleanProviderDisplayName("better-paseo-antigravity-work", "better-paseo-antigravity-work")).toBe(
      "Antigravity · work",
    );
    expect(cleanProviderDisplayName("better-paseo-antigravity", "better-paseo-antigravity")).toBe(
      "Antigravity",
    );
    expect(
      formatAccountSlotName({
        id: "better-paseo-antigravity-work",
        label: "better-paseo-antigravity-work",
        baseFamily: "better-paseo-antigravity",
        isCustomProfile: true,
      }),
    ).toBe("work");
    expect(
      formatAccountSlotName({
        id: "codex",
        label: "Codex",
        baseFamily: "codex",
        isCustomProfile: false,
      }),
    ).toBe("默认账号");
    expect(
      formatAccountSlotName({
        id: "codex-work",
        label: "Codex · 主力工作号",
        baseFamily: "codex",
        isCustomProfile: true,
      }),
    ).toBe("主力工作号");
  });

  test("maps AccountLifecycleState, host disabledFamilies, pause, and cooldown to unified badges", () => {
    const base = {
      enabled: true,
      familyDisabledOnHost: false,
      authStatus: "authenticated" as const,
      lifecycleState: "authenticated_ready" as const,
    };
    expect(
      accountLifecycleBadge({
        profile: { ...base, familyDisabledOnHost: true, lifecycleState: "disabled" },
        paused: false,
        hasCooldown: false,
        protectedFree: false,
        billing: "subscription",
      }).label,
    ).toBe("本机已禁用");
    expect(
      accountLifecycleBadge({
        profile: { ...base, lifecycleState: "created_unauthenticated", authStatus: "unauthenticated" },
        paused: false,
        hasCooldown: false,
        protectedFree: false,
        billing: "subscription",
      }).label,
    ).toBe("未登录");
    expect(
      accountLifecycleBadge({
        profile: { ...base, lifecycleState: "logging_in" },
        paused: false,
        hasCooldown: false,
        protectedFree: false,
        billing: "subscription",
      }).label,
    ).toBe("登录中");
    expect(
      accountLifecycleBadge({
        profile: { ...base, lifecycleState: "authenticated_refresh_degraded" },
        paused: false,
        hasCooldown: false,
        protectedFree: false,
        billing: "subscription",
      }).label,
    ).toBe("已登录·配额待刷新");
    expect(
      accountLifecycleBadge({
        profile: base,
        paused: false,
        hasCooldown: true,
        protectedFree: false,
        billing: "subscription",
      }).label,
    ).toBe("限额冷却");
    expect(
      accountLifecycleBadge({
        profile: base,
        paused: true,
        hasCooldown: false,
        protectedFree: false,
        billing: "subscription",
      }).label,
    ).toBe("已停用");
    expect(
      accountLifecycleBadge({
        profile: base,
        paused: false,
        hasCooldown: false,
        protectedFree: false,
        billing: "subscription",
      }).label,
    ).toBe("正常");
  });
});

describe("unified recovery summary, route patience note, and dynamic recoveryHeadline", () => {
  test("summarizePolicy surfaces unified wait threshold when recovery is enabled and omits it when disabled", () => {
    const enabled = smartRouterSettingsSchema.parse({
      recovery: {
        enabled: true,
        routeFailoverEnabled: true,
        routeFailoverMinWaitMinutes: 50,
        errorRetryEnabled: true,
      },
    });
    expect(summarizePolicy(enabled)).toContain("自动切模/续跑/重试（50 分钟线）");

    const handoffOnly = smartRouterSettingsSchema.parse({
      recovery: {
        enabled: true,
        routeFailoverEnabled: false,
        routeFailoverMinWaitMinutes: 50,
        errorRetryEnabled: true,
      },
    });
    expect(summarizePolicy(handoffOnly)).toContain("自动续跑/重试（50 分钟线）");

    const immediate = smartRouterSettingsSchema.parse({
      recovery: {
        enabled: true,
        routeFailoverEnabled: true,
        routeFailoverMinWaitMinutes: 0,
        errorRetryEnabled: false,
      },
    });
    expect(summarizePolicy(immediate)).toContain("自动切模/续跑（立即切换）");

    const immediateHandoffOnly = smartRouterSettingsSchema.parse({
      recovery: {
        enabled: true,
        routeFailoverEnabled: false,
        routeFailoverMinWaitMinutes: 0,
        errorRetryEnabled: false,
      },
    });
    expect(summarizePolicy(immediateHandoffOnly)).toContain("自动续跑（立即交办）");

    const disabled = smartRouterSettingsSchema.parse({
      recovery: { enabled: false, routeFailoverMinWaitMinutes: 50 },
    });
    expect(summarizePolicy(disabled)).toContain("恢复关闭");
    expect(summarizePolicy(disabled)).not.toContain("50 分钟");
  });

  test("formatRouteFailoverNote returns null for inherit/undefined and concise labels for overrides", () => {
    expect(formatRouteFailoverNote(undefined)).toBeNull();
    expect(formatRouteFailoverNote({ mode: "inherit" })).toBeNull();
    expect(formatRouteFailoverNote({ mode: "wait_only" })).toBe("仅等重置");
    expect(formatRouteFailoverNote({ mode: "custom", minWaitMinutes: 50 })).toBe("限额耐心 50 分钟");
    expect(formatRouteFailoverNote({ mode: "custom", minWaitMinutes: 120 })).toBe("限额耐心 2 小时");
  });

  test("recoveryHeadline adapts to wait_only, noAutoDowngrade, familyLocked, custom threshold, and missing threshold", () => {
    const makeQuota = (patch: Partial<TrackedAutoResumeEntry["state"]>) =>
      mergeRecoveryEntries([{ ...quotaEntry, state: { ...quotaEntry.state, ...patch } }], [])[0]!;

    expect(recoveryHeadline(makeQuota({ mode: "wait", waitPolicyKind: "wait_only" }))).toContain("仅等重置");

    expect(
      recoveryHeadline(
        makeQuota({
          mode: "delegated",
          thresholdMinutes: 50,
          delegationGuard: {
            scope: "wait_only_long_horizon",
            familyLocked: false,
            sourceModelFamily: "anthropic",
            noAutoDowngrade: true,
          },
        }),
      ),
    ).toContain("仅等重置");

    const familyLocked = recoveryHeadline(
      makeQuota({
        mode: "delegated",
        thresholdMinutes: 50,
        delegationGuard: {
          scope: "direct_same_family",
          familyLocked: true,
          sourceModelFamily: "anthropic",
          noAutoDowngrade: false,
        },
      }),
    );
    expect(familyLocked).toContain("50 分钟");
    expect(familyLocked).toContain("同家族");

    const customThreshold = recoveryHeadline(
      makeQuota({
        mode: "delegated",
        thresholdMinutes: 50,
        delegationGuard: null,
      }),
    );
    expect(customThreshold).toContain("50 分钟");
    expect(customThreshold).not.toContain("5 小时");

    const missingThreshold = recoveryHeadline(
      makeQuota({
        mode: "delegated",
        thresholdMinutes: null,
        delegationGuard: null,
      }),
    );
    expect(missingThreshold).not.toContain("5 小时");
    expect(missingThreshold).toContain("Bot");
  });
});
