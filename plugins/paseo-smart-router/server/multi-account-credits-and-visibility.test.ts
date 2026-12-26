import { describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { parseConfigImport } from "../client/config-edit";
import { evaluateUsageReadiness } from "../shared/auto-resume";
import {
  deriveAccountLifecycleState,
  type ProviderRuntimeMeta,
} from "../shared/provider-family";
import {
  SMART_ROUTER_DRAFT_OVERRIDE_METADATA_KEY,
  isDraftOverrideEligibleStatus,
} from "../shared/route-metadata";
import { resolveSmartRoute } from "../shared/routing-engine";
import {
  routingPolicySchema,
  smartRouteConfigSchema,
  smartRouterSettingsSchema,
} from "../shared/settings";
import {
  getCodexCreditsState,
  isProtectedPaidCreditsReport,
  type NormalizedUsageReport,
} from "../shared/usage-types";
import { ClusterHealthCollector } from "./cluster-health";
import { CooldownStore } from "./cooldown-store";
import { DecisionLogStore } from "./decision-log";
import { attachProbedAccountId } from "./engine-profile-probes";
import { readAgentErrorRetryState } from "../shared/error-retry";
import { ErrorRetryCoordinator } from "./error-retry";
import { buildRouterPreview, handleAgentCreateBefore } from "./route-hook";
import { SmartRouterUsageCache, parseCliUsageJsonForTest } from "./usage-cache";
import { createSmartRouterUsageSource } from "./usage-source";
import { computeSmartRouterCatalogSignature } from "./virtual-provider";

const NOW = Date.parse("2026-12-18T08:00:00.000Z");
const HOUR = 3_600_000;

function isoAfterHours(hours: number): string {
  return new Date(NOW + hours * HOUR).toISOString();
}

// refreshUsage returns before the background write replaces the previous file.
async function waitForPersistedProtectedProviders(statePath: string, expected: string[]) {
  const timeoutMs = 2_000;
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    const raw = await readFile(statePath, "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return null;
    });
    const actual: unknown = raw === null ? "file missing" : JSON.parse(raw).protectedProviders;
    if (Bun.deepEquals(actual, expected)) return;
    if (performance.now() >= deadline) {
      throw new Error(
        `Timed out after ${timeoutMs}ms waiting for ${basename(statePath)} to persist ` +
          `protectedProviders=${JSON.stringify(expected)}, last saw ${JSON.stringify(actual)}`,
      );
    }
    await Bun.sleep(10);
  }
}

function makeFakeJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${header}.${body}.sig`;
}

async function writeCodexAuth(dir: string, accountId: string, email: string, planType: string) {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700);
  await writeFile(
    join(dir, "auth.json"),
    JSON.stringify({
      auth_mode: "chatgpt",
      OPENAI_API_KEY: null,
      tokens: {
        account_id: accountId,
        id_token: makeFakeJwt({
          email,
          "https://api.openai.com/auth": {
            chatgpt_account_id: accountId,
            chatgpt_plan_type: planType,
          },
        }),
        access_token: "synthetic-token-value",
      },
    }),
    { mode: 0o600 },
  );
}

describe("Red-First: paid subscription + credits policy & allowCreditsBurn guardrails", () => {
  const defaultPolicy = routingPolicySchema.parse({
    weeklyCutoffPct: 95,
    sessionCutoffPct: 95,
    excludeFreePlans: true,
    exhaustionBehavior: "fail_open_subscription",
  });

  const route = smartRouteConfigSchema.parse({
    id: "bug",
    name: "Bug",
    strategy: "priority",
    candidates: [
      { provider: "codex-alt", model: "gpt-6.3-astra", tier: "primary" },
      { provider: "codex", model: "gpt-6.3-astra", tier: "primary" },
    ],
  });

  const meta: ProviderRuntimeMeta[] = [
    {
      id: "codex",
      label: "Codex",
      extendsProvider: null,
      baseFamily: "codex",
      enabled: true,
      isCustomProfile: false,
      billingMode: "subscription",
      hasApiKeyEnv: false,
      baseUrlHost: null,
      isolatedHomePath: null,
      authStatus: "authenticated",
      accountLabel: "primary@example.com",
    },
    {
      id: "codex-alt",
      label: "Codex · alt",
      extendsProvider: "codex",
      baseFamily: "codex",
      enabled: true,
      isCustomProfile: true,
      billingMode: "subscription",
      hasApiKeyEnv: false,
      baseUrlHost: null,
      isolatedHomePath: "~/.ai-accounts/codex/alt",
      authStatus: "authenticated",
      accountLabel: "plus@example.com",
    },
  ];

  test("classifies paid subscription with credits as non-free while keeping free & credits-only protected", () => {
    const plusWithCredits: NormalizedUsageReport = {
      sourceId: "codex-alt",
      status: "available",
      planLabel: "plus",
      accountLabel: "plus@example.com",
      authStatus: "authenticated",
      windows: [
        { id: "five_hour", label: "5-hour", usedPct: 0, remainingPct: 100, resetsAt: isoAfterHours(5), durationSeconds: 18000 },
        { id: "weekly", label: "Weekly", usedPct: 0, remainingPct: 100, resetsAt: isoAfterHours(168), durationSeconds: 604800 },
      ],
      balances: [{ id: "credits", label: "Credits", remaining: 35410.82, unit: "credits" }],
    };
    const freeWithCredits: NormalizedUsageReport = {
      ...plusWithCredits,
      planLabel: "free",
    };
    const creditsOnlyUnknownPlan: NormalizedUsageReport = {
      sourceId: "codex-alt",
      status: "available",
      planLabel: null,
      windows: [],
      balances: [{ id: "credits", label: "Credits", remaining: 500, unit: "credits" }],
    };
    const thirtyDayFreeWindow: NormalizedUsageReport = {
      sourceId: "codex-alt",
      status: "available",
      planLabel: null,
      windows: [{ id: "2592000s", label: "30-day", usedPct: 5, remainingPct: 95, resetsAt: isoAfterHours(500), durationSeconds: 2592000 }],
      balances: [],
    };

    expect(isProtectedPaidCreditsReport(plusWithCredits)).toBe(false);
    expect(isProtectedPaidCreditsReport(freeWithCredits)).toBe(true);
    expect(isProtectedPaidCreditsReport(creditsOnlyUnknownPlan)).toBe(true);
    expect(isProtectedPaidCreditsReport(thirtyDayFreeWindow)).toBe(true);
  });

  test("routes paid+credits normally below cutoff, blocks fail-open spillover when allowCreditsBurn=false, and burns credits when allowCreditsBurn=true until balance reaches 0", () => {
    const plusHealthy: NormalizedUsageReport = {
      sourceId: "codex-alt",
      status: "available",
      planLabel: "plus",
      accountLabel: "plus@example.com",
      authStatus: "authenticated",
      observedAt: new Date(NOW).toISOString(),
      windows: [
        { id: "five_hour", label: "5-hour", usedPct: 10, remainingPct: 90, resetsAt: isoAfterHours(4), durationSeconds: 18000 },
        { id: "weekly", label: "Weekly", usedPct: 20, remainingPct: 80, resetsAt: isoAfterHours(120), durationSeconds: 604800 },
      ],
      balances: [{ id: "credits", label: "Credits", remaining: 35410.82, unit: "credits" }],
    };
    const proliteExhausted: NormalizedUsageReport = {
      sourceId: "codex",
      status: "available",
      planLabel: "prolite",
      accountLabel: "primary@example.com",
      authStatus: "authenticated",
      windows: [
        { id: "weekly", label: "Weekly", usedPct: 100, remainingPct: 0, resetsAt: isoAfterHours(90), durationSeconds: 604800 },
      ],
      balances: [{ id: "credits", label: "Credits", remaining: 0, unit: "credits" }],
    };

    // 1) Below cutoff -> Plus with credits is healthy and wins cleanly
    const healthyRes = resolveSmartRoute({
      route,
      policy: defaultPolicy,
      reports: [plusHealthy, proliteExhausted],
      availableProviders: new Set(["codex", "codex-alt"]),
      providerMeta: meta,
      nowMs: NOW,
    });
    expect(healthyRes.ok).toBe(true);
    if (!healthyRes.ok) return;
    expect(healthyRes.winner.provider).toBe("codex-alt");
    expect(healthyRes.evaluations[0]?.status).toBe("healthy");

    // 2) Above cutoff + allowCreditsBurn=false -> must NOT fail-open onto codex-alt (spills to non-credits codex instead)
    const plusExhaustedWithCredits: NormalizedUsageReport = {
      ...plusHealthy,
      windows: [
        { id: "five_hour", label: "5-hour", usedPct: 100, remainingPct: 0, resetsAt: isoAfterHours(3), durationSeconds: 18000 },
        { id: "weekly", label: "Weekly", usedPct: 98, remainingPct: 2, resetsAt: isoAfterHours(120), durationSeconds: 604800 },
      ],
    };
    const noSpillover = resolveSmartRoute({
      route,
      policy: defaultPolicy,
      reports: [plusExhaustedWithCredits, proliteExhausted],
      availableProviders: new Set(["codex", "codex-alt"]),
      providerMeta: meta,
      nowMs: NOW,
    });
    expect(noSpillover.ok).toBe(true);
    if (!noSpillover.ok) return;
    expect(noSpillover.winner.provider).toBe("codex");
    expect(noSpillover.winner.reason).toBe("fail_open_exhausted");

    // 2b) Only candidate is exhausted paid+credits with allowCreditsBurn=false -> fail-open refuses to burn credits
    const onlyCreditsCandidate = resolveSmartRoute({
      route: smartRouteConfigSchema.parse({
        id: "solo",
        name: "Solo",
        strategy: "priority",
        candidates: [{ provider: "codex-alt", model: "gpt-6.3-astra", tier: "primary" }],
      }),
      policy: defaultPolicy,
      reports: [plusExhaustedWithCredits],
      availableProviders: new Set(["codex-alt"]),
      providerMeta: meta,
      nowMs: NOW,
    });
    expect(onlyCreditsCandidate.ok).toBe(false);

    // 2c) Manual billingMode="metered" on non-API-key subscription with credits cannot bypass cutoff
    const meteredBypassAttempt = resolveSmartRoute({
      route: smartRouteConfigSchema.parse({
        id: "solo",
        name: "Solo",
        strategy: "priority",
        candidates: [{ provider: "codex-alt", model: "gpt-6.3-astra", tier: "primary" }],
      }),
      policy: { ...defaultPolicy, exhaustionBehavior: "allow_fallback_tier" },
      reports: [plusExhaustedWithCredits],
      availableProviders: new Set(["codex-alt"]),
      providerMeta: meta,
      providerControls: {
        "codex-alt": { paused: false, billingMode: "metered", allowCreditsBurn: false, note: "" },
      },
      nowMs: NOW,
    });
    expect(meteredBypassAttempt.ok).toBe(false);

    // 3) Above cutoff + allowCreditsBurn=true + credits > 0 -> stays healthy and burns credits
    const burnAllowed = resolveSmartRoute({
      route,
      policy: defaultPolicy,
      reports: [plusExhaustedWithCredits, proliteExhausted],
      availableProviders: new Set(["codex", "codex-alt"]),
      providerMeta: meta,
      providerControls: {
        "codex-alt": { paused: false, billingMode: "auto", allowCreditsBurn: true, note: "" },
      },
      nowMs: NOW,
    });
    expect(burnAllowed.ok).toBe(true);
    if (!burnAllowed.ok) return;
    expect(burnAllowed.winner.provider).toBe("codex-alt");
    expect(burnAllowed.evaluations[0]?.status).toBe("healthy");
    expect(burnAllowed.evaluations[0]?.quotaSummary).toContain("credits");

    // 4) Once credits drop to 0 -> allowCreditsBurn=true automatically reverts to normal cutoff
    const plusExhaustedZeroCredits: NormalizedUsageReport = {
      ...plusExhaustedWithCredits,
      balances: [{ id: "credits", label: "Credits", remaining: 0, unit: "credits" }],
    };
    const afterDepleted = resolveSmartRoute({
      route,
      policy: { ...defaultPolicy, exhaustionBehavior: "fail_closed" },
      reports: [plusExhaustedZeroCredits, proliteExhausted],
      availableProviders: new Set(["codex", "codex-alt"]),
      providerMeta: meta,
      providerControls: {
        "codex-alt": { paused: false, billingMode: "auto", allowCreditsBurn: true, note: "" },
      },
      nowMs: NOW,
    });
    expect(afterDepleted.ok).toBe(false);
    expect(afterDepleted.evaluations[0]?.status).toBe("weekly_exhausted");

    // 5) allowCreditsBurn=true NEVER overrides Free-plan protection
    const freeReport: NormalizedUsageReport = {
      ...plusHealthy,
      planLabel: "free",
    };
    const freeStillBlocked = resolveSmartRoute({
      route,
      policy: defaultPolicy,
      reports: [freeReport],
      availableProviders: new Set(["codex-alt"]),
      providerMeta: meta,
      providerControls: {
        "codex-alt": { paused: false, billingMode: "auto", allowCreditsBurn: true, note: "" },
      },
      nowMs: NOW,
    });
    expect(freeStillBlocked.ok).toBe(false);
    expect(freeStillBlocked.evaluations[0]?.status).toBe("protected_free_plan");
  });

  test("red-team H7 & C2: single 5h window enforces sessionCutoffPct, Claude 5h window exhausts auto-resume, and auto-resume respects paid+credits cutoff", () => {
    const single5h = resolveSmartRoute({
      route: smartRouteConfigSchema.parse({
        id: "r",
        name: "R",
        strategy: "priority",
        candidates: [{ provider: "codex", model: "gpt-6.3-astra", tier: "primary" }],
      }),
      policy: routingPolicySchema.parse({ weeklyCutoffPct: 95, sessionCutoffPct: 80 }),
      reports: [
        {
          sourceId: "codex",
          status: "available",
          planLabel: "pro",
          windows: [{ id: "5h", label: "5h", usedPct: 90, remainingPct: 10, resetsAt: isoAfterHours(2), durationSeconds: 18000 }],
          balances: [],
        },
      ],
      availableProviders: new Set(["codex"]),
      nowMs: NOW,
    });
    expect(single5h.evaluations[0]?.status).toBe("session_exhausted");

    const claude5h = evaluateUsageReadiness({
      provider: "claude",
      model: "claude-opus-5-5",
      reports: [
        {
          sourceId: "claude",
          status: "available",
          planLabel: "Pro",
          windows: [
            { id: "5h", label: "5h", usedPct: 100, remainingPct: 0, resetsAt: isoAfterHours(2), durationSeconds: 18000 },
            { id: "seven_day", label: "Weekly", usedPct: 12, remainingPct: 88, resetsAt: isoAfterHours(100), durationSeconds: 604800 },
          ],
          balances: [],
        },
      ],
      nowMs: NOW,
    });
    expect(claude5h.status).toBe("exhausted");

    const paidCreditsAtCutoff = evaluateUsageReadiness({
      provider: "codex-alt",
      model: "gpt-6.3-astra",
      reports: [
        {
          sourceId: "codex-alt",
          status: "available",
          planLabel: "plus",
          windows: [
            { id: "five_hour", label: "5-hour", usedPct: 10, remainingPct: 90, resetsAt: isoAfterHours(3), durationSeconds: 18000 },
            { id: "weekly", label: "Weekly", usedPct: 96, remainingPct: 4, resetsAt: isoAfterHours(120), durationSeconds: 604800 },
          ],
          balances: [{ id: "credits", label: "Credits", remaining: 1000, unit: "credits" }],
        },
      ],
      nowMs: NOW,
      weeklyCutoffPct: 95,
      sessionCutoffPct: 95,
      allowCreditsBurn: false,
    });
    expect(paidCreditsAtCutoff.status).not.toBe("ready");
  });

  test("red-team H9: cross-host JSON import strips allowCreditsBurn opt-in", () => {
    const current = smartRouterSettingsSchema.parse({});
    const imported = parseConfigImport(
      JSON.stringify({
        providerControls: {
          "codex-alt": { paused: false, billingMode: "auto", allowCreditsBurn: true, note: "expiring" },
        },
      }),
      current,
    );
    expect(imported.ok).toBe(true);
    if (!imported.ok) return;
    expect(imported.config.providerControls["codex-alt"]?.allowCreditsBurn).toBe(false);
  });
});

describe("Red-First: multi-account Codex & Claude CLI attribution and state healing", () => {
  test("attributes duplicate sourceId=codex CLI entries accurately by accountId, heals poisoned router-state.json, and avoids email swap", async () => {
    const fakeHome = await mkdtemp(join(tmpdir(), "sr-multi-codex-"));
    try {
      const defaultCodexDir = join(fakeHome, ".codex");
      const altCodexDir = join(fakeHome, ".ai-accounts", "codex", "alt");
      await writeCodexAuth(defaultCodexDir, "acct-prolite-1", "primary@example.com", "prolite");
      await writeCodexAuth(altCodexDir, "acct-plus-2", "secondary@example.com", "plus");

      const statePath = join(fakeHome, "router-state.json");
      await writeFile(
        statePath,
        JSON.stringify({
          protectedProviders: ["codex", "codex-alt"],
          updatedAt: new Date(NOW - 60_000).toISOString(),
        }),
        "utf8",
      );

      const cliJson = JSON.stringify([
        {
          id: "codex:acct-prolite-1",
          sourceId: "codex",
          account: { label: "primary@example.com" },
          report: {
            status: "available",
            planLabel: "prolite",
            windows: [{ id: "weekly", label: "Weekly", usedPct: 100, remainingPct: 0, resetsAt: isoAfterHours(96), durationSeconds: 604800 }],
            balances: [{ id: "credits", label: "Credits", remaining: 0, unit: "credits" }],
          },
        },
        {
          id: "codex:acct-plus-2",
          sourceId: "codex",
          account: { label: "secondary@example.com" },
          report: {
            status: "available",
            planLabel: "plus",
            windows: [
              { id: "five_hour", label: "5-hour", usedPct: 0, remainingPct: 100, resetsAt: isoAfterHours(5), durationSeconds: 18000 },
              { id: "weekly", label: "Weekly", usedPct: 0, remainingPct: 100, resetsAt: isoAfterHours(168), durationSeconds: 604800 },
            ],
            balances: [{ id: "credits", label: "Credits", remaining: 35410.82, unit: "credits" }],
          },
        },
      ]);

      const parsedCli = parseCliUsageJsonForTest(cliJson);
      expect(parsedCli).not.toBeNull();

      const cache = new SmartRouterUsageCache({
        statePath,
        homeOverride: fakeHome,
        now: () => NOW,
        probeUsage: async () => parsedCli ?? [],
        readDisabledProviders: async () => new Set(),
        readProviderMetaResult: async () => ({
          readError: false,
          meta: [
            {
              id: "codex-alt",
              label: "Codex · alt",
              extendsProvider: "codex",
              baseFamily: "codex",
              enabled: true,
              isCustomProfile: true,
              billingMode: "subscription",
              hasApiKeyEnv: false,
              baseUrlHost: null,
              isolatedHomePath: altCodexDir,
              authStatus: "authenticated",
              accountLabel: null,
            },
          ],
        }),
        probeExtendedProfiles: async () => [
          {
            sourceId: "codex-alt",
            status: "available",
            planLabel: "plus",
            accountLabel: "secondary@example.com",
            authStatus: "authenticated",
            windows: [
              { id: "5h", label: "5h", usedPct: 0, remainingPct: 100, resetsAt: isoAfterHours(5), durationSeconds: 18000 },
              { id: "weekly", label: "Weekly", usedPct: 0, remainingPct: 100, resetsAt: isoAfterHours(168), durationSeconds: 604800 },
            ],
            balances: [{ id: "credits", label: "Credits", remaining: 35410.82, unit: "credits" }],
          },
        ],
      });

      // Seed host catalog so default built-in "codex" appears in providerMeta just like a live multi-account host.
      await cache.getHostProviders({
        providers: {
          snapshot: async () => ({
            providers: [
              { provider: "codex", label: "Codex", available: true, enabled: true },
              { provider: "codex-alt", label: "Codex · alt", available: true, enabled: true },
            ],
          }),
        },
      } as never);

      const reports = await cache.refreshUsage(null, { forceRefresh: true });
      const codexReports = reports.filter((r) => r.sourceId === "codex");
      const altReports = reports.filter((r) => r.sourceId === "codex-alt");

      expect(codexReports.length).toBe(1);
      expect(codexReports[0]?.accountLabel).toBe("primary@example.com");
      expect(codexReports[0]?.planLabel).toBe("prolite");
      expect(altReports.length).toBe(1);
      expect(altReports[0]?.accountLabel).toBe("secondary@example.com");
      expect(altReports[0]?.planLabel).toBe("plus");
      // Forced refresh must deduplicate `five_hour` + `5h` into a single 5h window.
      expect(altReports[0]?.windows.length).toBe(2);

      const mergedMeta = await cache.getProviderMeta();
      expect(mergedMeta.find((m) => m.id === "codex")?.accountLabel).toBe("primary@example.com");
      expect(mergedMeta.find((m) => m.id === "codex-alt")?.accountLabel).toBe("secondary@example.com");

      // Both poisoned entries must be healed out of knownProtectedProviders and persisted.
      const protectedAfter = await cache.getKnownProtectedProviders();
      expect(protectedAfter.has("codex")).toBe(false);
      expect(protectedAfter.has("codex-alt")).toBe(false);
      await waitForPersistedProtectedProviders(statePath, []);
    } finally {
      await rm(fakeHome, { recursive: true, force: true });
    }
  });

  test("attributes duplicate sourceId=claude CLI entries by accountUuid.organizationUuid (sibling fix) and rejects same-email distinct-ID merge", async () => {
    const fakeHome = await mkdtemp(join(tmpdir(), "sr-multi-claude-"));
    try {
      const altClaudeDir = join(fakeHome, ".ai-accounts", "claude", "work");
      await mkdir(altClaudeDir, { recursive: true, mode: 0o700 });
      await chmod(altClaudeDir, 0o700);

      // Same email across two different orgs — MUST bind strictly by UUID, never merge by email!
      await writeFile(
        join(fakeHome, ".claude.json"),
        JSON.stringify({
          oauthAccount: {
            accountUuid: "u-1",
            organizationUuid: "org-personal",
            emailAddress: "shared@example.com",
          },
        }),
      );
      await writeFile(
        join(altClaudeDir, ".claude.json"),
        JSON.stringify({
          oauthAccount: {
            accountUuid: "u-1",
            organizationUuid: "org-work",
            emailAddress: "shared@example.com",
          },
        }),
      );

      const cliJson = JSON.stringify([
        {
          id: "claude:u-1.org-personal",
          sourceId: "claude",
          account: { label: "shared@example.com" },
          report: {
            status: "available",
            planLabel: "Pro",
            windows: [{ id: "weekly", label: "Weekly", usedPct: 20, remainingPct: 80, resetsAt: isoAfterHours(100), durationSeconds: 604800 }],
            balances: [],
          },
        },
        {
          id: "claude:u-1.org-work",
          sourceId: "claude",
          account: { label: "shared@example.com" },
          report: {
            status: "available",
            planLabel: "Max",
            windows: [{ id: "weekly", label: "Weekly", usedPct: 75, remainingPct: 25, resetsAt: isoAfterHours(50), durationSeconds: 604800 }],
            balances: [],
          },
        },
      ]);

      const parsedCli = parseCliUsageJsonForTest(cliJson);
      const cache = new SmartRouterUsageCache({
        statePath: join(fakeHome, "state.json"),
        homeOverride: fakeHome,
        now: () => NOW,
        probeUsage: async () => parsedCli ?? [],
        readDisabledProviders: async () => new Set(),
        readProviderMetaResult: async () => ({
          readError: false,
          meta: [
            {
              id: "claude-work",
              label: "Claude · work",
              extendsProvider: "claude",
              baseFamily: "claude",
              enabled: true,
              isCustomProfile: true,
              billingMode: "subscription",
              hasApiKeyEnv: false,
              baseUrlHost: null,
              isolatedHomePath: altClaudeDir,
              authStatus: "authenticated",
              accountLabel: null,
            },
          ],
        }),
        probeExtendedProfiles: async () => [],
      });

      const reports = await cache.refreshUsage(null, { forceRefresh: false });
      const claudeMain = reports.filter((r) => r.sourceId === "claude");
      const claudeWork = reports.filter((r) => r.sourceId === "claude-work");
      expect(claudeMain.length).toBe(1);
      expect(claudeMain[0]?.planLabel).toBe("Pro");
      expect(claudeMain[0]?.windows[0]?.usedPct).toBe(20);
      expect(claudeWork.length).toBe(1);
      expect(claudeWork[0]?.planLabel).toBe("Max");
      expect(claudeWork[0]?.windows[0]?.usedPct).toBe(75);
    } finally {
      await rm(fakeHome, { recursive: true, force: true });
    }
  });

  test("logged-out default codex never inherits an isolated custom slot's CLI report", async () => {
    const fakeHome = await mkdtemp(join(tmpdir(), "sr-loggedout-default-"));
    try {
      const altCodexDir = join(fakeHome, ".ai-accounts", "codex", "alt");
      // Default ~/.codex/auth.json is intentionally absent!
      await writeCodexAuth(altCodexDir, "acct-plus-2", "secondary@example.com", "plus");

      const parsedCli = parseCliUsageJsonForTest(
        JSON.stringify([
          {
            id: "codex:acct-plus-2",
            sourceId: "codex",
            account: { label: "secondary@example.com" },
            report: {
              status: "available",
              planLabel: "plus",
              windows: [{ id: "weekly", label: "Weekly", usedPct: 5, remainingPct: 95, resetsAt: isoAfterHours(100), durationSeconds: 604800 }],
              balances: [{ id: "credits", label: "Credits", remaining: 1000, unit: "credits" }],
            },
          },
        ]),
      );

      const cache = new SmartRouterUsageCache({
        statePath: join(fakeHome, "state.json"),
        homeOverride: fakeHome,
        now: () => NOW,
        probeUsage: async () => parsedCli ?? [],
        readDisabledProviders: async () => new Set(),
        readProviderMetaResult: async () => ({
          readError: false,
          meta: [
            {
              id: "codex-alt",
              label: "Codex · alt",
              extendsProvider: "codex",
              baseFamily: "codex",
              enabled: true,
              isCustomProfile: true,
              billingMode: "subscription",
              hasApiKeyEnv: false,
              baseUrlHost: null,
              isolatedHomePath: altCodexDir,
              authStatus: "authenticated",
              accountLabel: null,
            },
          ],
        }),
        probeExtendedProfiles: async () => [],
      });

      const reports = await cache.refreshUsage(null, { forceRefresh: false });
      expect(reports.filter((r) => r.sourceId === "codex").length).toBe(0);
      expect(reports.filter((r) => r.sourceId === "codex-alt").length).toBe(1);
    } finally {
      await rm(fakeHome, { recursive: true, force: true });
    }
  });
});

describe("Red-First: built-in provider lifecycle (unavailable vs created_unauthenticated)", () => {
  test("uninstalled built-in providers (copilot, opencode, muse) derive 'unavailable', never 'created_unauthenticated'", () => {
    const state = deriveAccountLifecycleState({
      enabled: true,
      familyDisabledOnHost: false,
      authStatus: "unknown",
      isCustomProfile: false,
      hostAvailable: false,
      usageReportStatus: null,
    });
    expect(state).toBe("unavailable");

    // User-created custom isolated slot still derives 'created_unauthenticated' so login prompt works!
    const customState = deriveAccountLifecycleState({
      enabled: true,
      familyDisabledOnHost: false,
      authStatus: "unauthenticated",
      isCustomProfile: true,
      hostAvailable: false,
      usageReportStatus: null,
    });
    expect(customState).toBe("created_unauthenticated");
  });
});

describe("Red-Team hardening invariants (C1, C3, H4, H5, H9, H10, M13)", () => {
  test("C1: fail_closed refuses usage_unknown, knownCreditsProviders blocks unknown fail-open, and draft pin cannot bypass exhausted protected credits", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sr-rt-c1-"));
    try {
      const route = smartRouteConfigSchema.parse({
        id: "bug",
        name: "Bug",
        strategy: "priority",
        candidates: [{ provider: "codex-alt", model: "gpt-6.3-astra", tier: "primary" }],
      });
      const meta: ProviderRuntimeMeta[] = [
        {
          id: "codex-alt",
          label: "Codex · alt",
          extendsProvider: "codex",
          baseFamily: "codex",
          enabled: true,
          isCustomProfile: true,
          billingMode: "subscription",
          hasApiKeyEnv: false,
          baseUrlHost: null,
          isolatedHomePath: join(dir, "alt"),
          authStatus: "authenticated",
          accountLabel: "plus@example.com",
        },
      ];

      // 1) fail_closed must NOT pick usage_unknown
      const failClosedUnknown = resolveSmartRoute({
        route,
        policy: routingPolicySchema.parse({ exhaustionBehavior: "fail_closed" }),
        reports: [],
        availableProviders: new Set(["codex-alt"]),
        providerMeta: meta,
        nowMs: NOW,
      });
      expect(failClosedUnknown.ok).toBe(false);

      // 2) fail_open_subscription must NOT pick usage_unknown when slot is in knownCreditsProviders with allowCreditsBurn=false
      const knownCreditsUnknown = resolveSmartRoute({
        route,
        policy: routingPolicySchema.parse({ exhaustionBehavior: "fail_open_subscription" }),
        reports: [],
        availableProviders: new Set(["codex-alt"]),
        providerMeta: meta,
        knownCreditsProviders: new Set(["codex-alt"]),
        nowMs: NOW,
      });
      expect(knownCreditsUnknown.ok).toBe(false);
      expect(knownCreditsUnknown.evaluations[0]?.hasProtectedCredits).toBe(true);

      // 3) Draft manual pin must NOT bypass exhausted protected credits
      expect(isDraftOverrideEligibleStatus("weekly_exhausted", true)).toBe(false);
      expect(isDraftOverrideEligibleStatus("healthy", true)).toBe(true);

      const exhaustedCreditsReport: NormalizedUsageReport = {
        sourceId: "codex-alt",
        status: "available",
        planLabel: "plus",
        accountLabel: "plus@example.com",
        authStatus: "authenticated",
        windows: [
          { id: "five_hour", label: "5-hour", usedPct: 100, remainingPct: 0, resetsAt: isoAfterHours(3), durationSeconds: 18000 },
          { id: "weekly", label: "Weekly", usedPct: 98, remainingPct: 2, resetsAt: isoAfterHours(100), durationSeconds: 604800 },
        ],
        balances: [{ id: "credits", label: "Credits", remaining: 1200, unit: "credits" }],
      };
      const cache = new SmartRouterUsageCache({
        statePath: join(dir, "state.json"),
        homeOverride: dir,
        now: () => NOW,
        probeUsage: async () => [exhaustedCreditsReport],
        readDisabledProviders: async () => new Set(),
        readProviderMetaResult: async () => ({ readError: false, meta }),
        probeExtendedProfiles: async () => [],
      });
      const fakePaseo = {
        providers: {
          snapshot: async () => ({
            providers: [{ provider: "codex-alt", label: "Codex · alt", available: true, enabled: true }],
          }),
        },
      };
      const config = smartRouterSettingsSchema.parse({ routes: [route] });
      const decisionLog = new DecisionLogStore(join(dir, "decisions.json"));

      await expect(
        handleAgentCreateBefore(
          {
            request: {
              config: { provider: "smart-router" as never, model: "bug", cwd: dir },
              metadata: {
                [SMART_ROUTER_DRAFT_OVERRIDE_METADATA_KEY]: {
                  routeId: "bug",
                  provider: "codex-alt",
                  model: "gpt-6.3-astra",
                },
              },
            },
          } as never,
          { paseo: fakePaseo as never, getConfig: () => config, usageCache: cache, decisionLog, now: () => NOW },
        ),
      ).rejects.toThrow();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("C3: smart-routed default codex strips caller CODEX_HOME overrides from both request.env and config.env", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sr-rt-c3-"));
    try {
      const route = smartRouteConfigSchema.parse({
        id: "bug",
        name: "Bug",
        strategy: "priority",
        candidates: [{ provider: "codex", model: "gpt-6.3-astra", tier: "primary" }],
      });
      const cache = new SmartRouterUsageCache({
        statePath: join(dir, "state.json"),
        homeOverride: dir,
        now: () => NOW,
        probeUsage: async () => [
          {
            sourceId: "codex",
            status: "available",
            planLabel: "prolite",
            accountLabel: "primary@example.com",
            authStatus: "authenticated",
            windows: [{ id: "weekly", label: "Weekly", usedPct: 10, remainingPct: 90, resetsAt: isoAfterHours(100), durationSeconds: 604800 }],
            balances: [],
          },
        ],
        readDisabledProviders: async () => new Set(),
        readProviderMetaResult: async () => ({ readError: false, meta: [] }),
        probeExtendedProfiles: async () => [],
      });
      const fakePaseo = {
        providers: {
          snapshot: async () => ({
            providers: [{ provider: "codex", label: "Codex", available: true, enabled: true }],
          }),
        },
      };
      const res = await handleAgentCreateBefore(
        {
          request: {
            config: {
              provider: "smart-router" as never,
              model: "bug",
              cwd: dir,
              env: { CODEX_HOME: "/tmp/other-account", SAFE_KEY: "keep" },
            },
            env: { CODEX_HOME: "/tmp/other-account", SAFE_REQ: "keep2" },
          },
        } as never,
        {
          paseo: fakePaseo as never,
          getConfig: () => smartRouterSettingsSchema.parse({ routes: [route] }),
          usageCache: cache,
          decisionLog: new DecisionLogStore(join(dir, "decisions.json")),
          now: () => NOW,
        },
      );
      expect(res?.config.provider).toBe("codex");
      expect((res?.config as { env?: Record<string, string> }).env).toEqual({ SAFE_KEY: "keep" });
      expect(res?.env).toEqual({ SAFE_REQ: "keep2" });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("H5 & H4: forced direct probe overrides stale positive credits to 0 regardless of order, anonymous SDK fallback is dropped on multi-account host, and no internal fields leak", async () => {
    const fakeHome = await mkdtemp(join(tmpdir(), "sr-rt-h5-"));
    try {
      const altCodexDir = join(fakeHome, ".ai-accounts", "codex", "alt");
      await writeCodexAuth(join(fakeHome, ".codex"), "acct-1", "primary@example.com", "prolite");
      await writeCodexAuth(altCodexDir, "acct-2", "plus@example.com", "plus");

      const staleCli = parseCliUsageJsonForTest(
        JSON.stringify([
          {
            id: "codex:acct-2",
            sourceId: "codex",
            account: { label: "plus@example.com" },
            report: {
              status: "available",
              planLabel: "plus",
              windows: [
                { id: "five_hour", label: "5-hour", usedPct: 90, remainingPct: 10, resetsAt: isoAfterHours(2), durationSeconds: 18000 },
                { id: "weekly", label: "Weekly", usedPct: 100, remainingPct: 0, resetsAt: isoAfterHours(100), durationSeconds: 604800 },
              ],
              balances: [{ id: "credits", label: "Credits", remaining: 35410.82, unit: "credits" }],
            },
          },
        ]),
      );

      const cache = new SmartRouterUsageCache({
        statePath: join(fakeHome, "state.json"),
        homeOverride: fakeHome,
        now: () => NOW,
        probeUsage: async () => staleCli ?? [],
        readDisabledProviders: async () => new Set(),
        readProviderMetaResult: async () => ({
          readError: false,
          meta: [
            {
              id: "codex-alt",
              label: "Codex · alt",
              extendsProvider: "codex",
              baseFamily: "codex",
              enabled: true,
              isCustomProfile: true,
              billingMode: "subscription",
              hasApiKeyEnv: false,
              baseUrlHost: null,
              isolatedHomePath: altCodexDir,
              authStatus: "authenticated",
              accountLabel: null,
            },
          ],
        }),
        probeExtendedProfiles: async () => [
          {
            sourceId: "codex-alt",
            status: "available",
            planLabel: "plus",
            accountLabel: "plus@example.com",
            authStatus: "authenticated",
            windows: [
              { id: "5h", label: "5h", usedPct: 92, remainingPct: 8, resetsAt: isoAfterHours(2), durationSeconds: 18000 },
              { id: "weekly", label: "Weekly", usedPct: 100, remainingPct: 0, resetsAt: isoAfterHours(100), durationSeconds: 604800 },
            ],
            balances: [{ id: "credits", label: "Credits", remaining: 0, unit: "credits" }],
          },
        ],
      });

      const refreshed = await cache.refreshUsage(null, { forceRefresh: true });
      const alt = refreshed.find((r) => r.sourceId === "codex-alt")!;
      expect(alt).toBeDefined();
      expect(alt.balances[0]?.remaining).toBe(0);
      expect(alt.windows.length).toBe(2);
      // Verify no internal _entryId / _accountId / _fromDirectProbe fields leaked into public report!
      expect(Object.keys(alt).some((k) => k.startsWith("_"))).toBe(false);

      // Anonymous SDK fallback (no id, no accountLabel) on multi-account host must be dropped
      const anonCache = new SmartRouterUsageCache({
        statePath: join(fakeHome, "state-anon.json"),
        homeOverride: fakeHome,
        now: () => NOW,
        probeUsage: async () => [
          {
            sourceId: "codex",
            status: "available",
            planLabel: "plus",
            windows: [{ id: "weekly", label: "Weekly", usedPct: 10, remainingPct: 90, resetsAt: isoAfterHours(100), durationSeconds: 604800 }],
            balances: [],
          },
        ],
        readDisabledProviders: async () => new Set(),
        readProviderMetaResult: async () => ({
          readError: false,
          meta: [
            {
              id: "codex-alt",
              label: "Codex · alt",
              extendsProvider: "codex",
              baseFamily: "codex",
              enabled: true,
              isCustomProfile: true,
              billingMode: "subscription",
              hasApiKeyEnv: false,
              baseUrlHost: null,
              isolatedHomePath: altCodexDir,
              authStatus: "authenticated",
              accountLabel: null,
            },
          ],
        }),
        probeExtendedProfiles: async () => [],
      });
      const anonReports = await anonCache.refreshUsage(null, { forceRefresh: true });
      expect(anonReports.filter((r) => r.sourceId === "codex").length).toBe(0);
    } finally {
      await rm(fakeHome, { recursive: true, force: true });
    }
  });

  test("H9, H10 & M13: catalog signature reflects allowCreditsBurn, windowless available report does not heal knownProtectedProviders, and cluster-health/usage-source honor credits guards", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sr-rt-m13-"));
    try {
      const statePath = join(dir, "state.json");
      await writeFile(
        statePath,
        JSON.stringify({
          protectedProviders: ["codex-free"],
          updatedAt: new Date(NOW - 1000).toISOString(),
        }),
        "utf8",
      );

      // Windowless available report must NOT clear knownProtectedProviders (H10)
      const cache = new SmartRouterUsageCache({
        statePath,
        homeOverride: dir,
        now: () => NOW,
        probeUsage: async () => [
          {
            sourceId: "codex-free",
            status: "available",
            planLabel: "plus",
            windows: [],
            balances: [],
          },
          {
            sourceId: "codex",
            status: "available",
            planLabel: "plus",
            accountLabel: "plus@example.com",
            windows: [
              { id: "five_hour", label: "5h", usedPct: 100, remainingPct: 0, resetsAt: isoAfterHours(3), durationSeconds: 18000 },
              { id: "weekly", label: "Weekly", usedPct: 98, remainingPct: 2, resetsAt: isoAfterHours(100), durationSeconds: 604800 },
            ],
            balances: [{ id: "credits", label: "Credits", remaining: 5000, unit: "credits" }],
          },
        ],
        readDisabledProviders: async () => new Set(),
        readProviderMetaResult: async () => ({ readError: false, meta: [] }),
        probeExtendedProfiles: async () => [],
      });

      const fakePaseo = {
        hosts: { list: async () => ({ self: { serverId: "srv_1", label: "Host" }, hosts: [] }) },
        agents: { list: async () => ({ entries: [] }) },
        providers: {
          snapshot: async () => ({
            providers: [
              { provider: "codex", label: "Codex", available: true, enabled: true },
              { provider: "codex-free", label: "Codex Free", available: true, enabled: true },
            ],
          }),
        },
      };

      await cache.refreshUsage(fakePaseo as never, { forceRefresh: true });
      const protectedSet = await cache.getKnownProtectedProviders();
      expect(protectedSet.has("codex-free")).toBe(true);

      // Cluster health must exclude BOTH codex-free (knownProtected) AND exhausted credits-protected codex when allowCreditsBurn=false
      const collector = new ClusterHealthCollector();
      const cooldownStore = new CooldownStore(join(dir, "cooldowns.json"));
      const cfgOff = smartRouterSettingsSchema.parse({
        routes: [
          {
            id: "bug",
            name: "Bug",
            strategy: "priority",
            candidates: [{ provider: "codex", model: "gpt-6.3-astra", tier: "primary" }],
          },
        ],
      });
      const healthOff = await collector.collectLocalHostHealth({
        paseo: fakePaseo as never,
        config: cfgOff,
        usageCache: cache,
        cooldownStore,
        refresh: true,
        nowMs: NOW,
      });
      expect(healthOff.availableProviders).not.toContain("codex-free");
      expect(healthOff.availableProviders).not.toContain("codex");

      // Catalog signature changes when allowCreditsBurn flips (H9)
      const cfgOn = smartRouterSettingsSchema.parse({
        ...cfgOff,
        providerControls: {
          codex: { paused: false, billingMode: "auto", allowCreditsBurn: true, note: "" },
        },
      });
      const hostProviders = await cache.getHostProviders(fakePaseo as never);
      const sigOff = computeSmartRouterCatalogSignature({
        config: cfgOff,
        reports: cache.peekReports(),
        hostProviders,
        knownProtectedProviders: cache.peekKnownProtectedProviders(),
        knownCreditsProviders: cache.peekKnownCreditsProviders(),
        nowMs: NOW,
      });
      const sigOn = computeSmartRouterCatalogSignature({
        config: cfgOn,
        reports: cache.peekReports(),
        hostProviders,
        knownProtectedProviders: cache.peekKnownProtectedProviders(),
        knownCreditsProviders: cache.peekKnownCreditsProviders(),
        nowMs: NOW,
      });
      expect(sigOff).not.toBe(sigOn);

      // UsageSource omits codex-free from windows & codex-fast via knownProtectedProviders
      const src = createSmartRouterUsageSource({
        getConfig: () => cfgOff,
        usageCache: cache,
      });
      const discovered = await src.discover({
        kind: "session",
        provider: "smart-router",
        model: "bug",
        env: {},
      });
      expect(discovered[0]?.report?.status).toBe("available");
      if (discovered[0]?.report?.status === "available") {
        expect(discovered[0].report.windows.some((w) => w.id.startsWith("codex-free:"))).toBe(false);
      }

      // buildRouterPreview derives unavailable for uninstalled built-ins when snapshotLoaded=true
      const preview = await buildRouterPreview({
        paseo: {
          providers: {
            snapshot: async () => ({
              providers: [
                { provider: "codex", label: "Codex", available: true, enabled: true },
                { provider: "copilot", label: "GitHub Copilot", available: false, enabled: true },
              ],
            }),
          },
        } as never,
        config: cfgOff,
        usageCache: new SmartRouterUsageCache({
          statePath: join(dir, "state2.json"),
          homeOverride: dir,
          now: () => NOW,
          probeUsage: async () => [],
          readDisabledProviders: async () => new Set(),
          readProviderMetaResult: async () => ({ readError: false, meta: [] }),
          probeExtendedProfiles: async () => [],
        }),
        decisionLog: new DecisionLogStore(join(dir, "decisions2.json")),
        now: () => NOW,
      });
      expect(preview.providerProfiles.find((p) => p.id === "copilot")?.lifecycleState).toBe("unavailable");
      expect(preview.providerProfiles.find((p) => p.id === "codex")?.lifecycleState).toBe("authenticated_ready");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("Cross-family review #1, #2, #4, #6, #14, #15: decoupled credits protection, zero-credits cutoff, strict subscription windows, Fast isolation, and unified billing mode", async () => {
    const route = smartRouteConfigSchema.parse({
      id: "bug",
      name: "Bug",
      strategy: "priority",
      candidates: [
        { provider: "codex-plus", model: "gpt-6.3-astra", thinkingOptionId: "max", tier: "primary" },
      ],
    });
    const plusMeta: ProviderRuntimeMeta[] = [
      {
        id: "codex-plus",
        label: "Codex · plus",
        extendsProvider: "codex",
        baseFamily: "codex",
        enabled: true,
        isCustomProfile: true,
        billingMode: "subscription",
        hasApiKeyEnv: false,
        baseUrlHost: null,
        isolatedHomePath: "/tmp/codex-plus",
        authStatus: "authenticated",
        accountLabel: "plus@example.com",
      },
    ];
    const exhaustedPlusWithCredits: NormalizedUsageReport = {
      sourceId: "codex-plus",
      status: "available",
      planLabel: "plus",
      accountLabel: "plus@example.com",
      authStatus: "authenticated",
      windows: [
        { id: "five_hour", label: "5-hour", usedPct: 0, remainingPct: 100, resetsAt: isoAfterHours(4), durationSeconds: 18000 },
        { id: "weekly", label: "Weekly", usedPct: 100, remainingPct: 0, resetsAt: isoAfterHours(100), durationSeconds: 604800 },
      ],
      balances: [{ id: "credits", label: "Credits", remaining: 25, unit: "credits" }],
    };

    // #1a: excludeFreePlans=false + allowCreditsBurn=false STILL blocks fail_open_exhausted and manual override
    const noFreePolicy = routingPolicySchema.parse({
      excludeFreePlans: false,
      exhaustionBehavior: "fail_open_subscription",
    });
    const res1a = resolveSmartRoute({
      route,
      policy: noFreePolicy,
      reports: [exhaustedPlusWithCredits],
      availableProviders: new Set(["codex-plus"]),
      providerMeta: plusMeta,
      providerControls: {
        "codex-plus": { paused: false, billingMode: "auto", allowCreditsBurn: false, note: "" },
      },
      nowMs: NOW,
    });
    expect(res1a.ok).toBe(false);
    expect(res1a.evaluations[0]?.hasProtectedCredits).toBe(true);
    expect(isDraftOverrideEligibleStatus(res1a.evaluations[0]!.status, res1a.evaluations[0]!.hasProtectedCredits)).toBe(false);

    // #1b: excludeFreePlans=false + allowCreditsBurn=true NEVER lets a Free plan enter credits burn
    const freeReport: NormalizedUsageReport = {
      sourceId: "codex-plus",
      status: "available",
      planLabel: "free",
      accountLabel: "free@example.com",
      authStatus: "authenticated",
      windows: [
        { id: "weekly", label: "Weekly", usedPct: 100, remainingPct: 0, resetsAt: isoAfterHours(100), durationSeconds: 604800 },
      ],
      balances: [{ id: "credits", label: "Credits", remaining: 25, unit: "credits" }],
    };
    const res1b = resolveSmartRoute({
      route,
      policy: noFreePolicy,
      reports: [freeReport],
      availableProviders: new Set(["codex-plus"]),
      providerMeta: plusMeta,
      providerControls: {
        "codex-plus": { paused: false, billingMode: "auto", allowCreditsBurn: true, note: "" },
      },
      nowMs: NOW,
    });
    expect(res1b.ok).toBe(false);
    expect(res1b.evaluations[0]?.usingCreditsBurn).toBeUndefined();

    // #2: cold start with knownCreditsProviders + manual billingMode="metered" + allow_fallback_tier stays subscription & blocked
    const allowFallbackPolicy = routingPolicySchema.parse({
      exhaustionBehavior: "allow_fallback_tier",
    });
    const res2 = resolveSmartRoute({
      route,
      policy: allowFallbackPolicy,
      reports: [],
      availableProviders: new Set(["codex-plus"]),
      providerMeta: plusMeta,
      providerControls: {
        "codex-plus": { paused: false, billingMode: "metered", allowCreditsBurn: false, note: "" },
      },
      knownCreditsProviders: new Set(["codex-plus"]),
      nowMs: NOW,
    });
    expect(res2.ok).toBe(false);
    expect(res2.evaluations[0]?.isMetered).toBe(false);
    expect(res2.evaluations[0]?.hasProtectedCredits).toBe(true);

    // #4: allowCreditsBurn=true with credits=0 and weekly=98% (default cutoff 98%) is rejected across default fail-open, manual pin, auto-resume, and cluster-health
    const zeroCreditsReport: NormalizedUsageReport = {
      ...exhaustedPlusWithCredits,
      windows: [
        { id: "five_hour", label: "5-hour", usedPct: 10, remainingPct: 90, resetsAt: isoAfterHours(4), durationSeconds: 18000 },
        { id: "weekly", label: "Weekly", usedPct: 98, remainingPct: 2, resetsAt: isoAfterHours(100), durationSeconds: 604800 },
      ],
      balances: [{ id: "credits", label: "Credits", remaining: 0, unit: "credits" }],
    };
    const defaultPolicy = routingPolicySchema.parse({ exhaustionBehavior: "fail_open_subscription" });
    const res4 = resolveSmartRoute({
      route,
      policy: defaultPolicy,
      reports: [zeroCreditsReport],
      availableProviders: new Set(["codex-plus"]),
      providerMeta: plusMeta,
      providerControls: {
        "codex-plus": { paused: false, billingMode: "auto", allowCreditsBurn: true, note: "" },
      },
      nowMs: NOW,
    });
    expect(res4.ok).toBe(false);
    expect(res4.evaluations[0]?.status).toBe("weekly_exhausted");
    expect(res4.evaluations[0]?.hasProtectedCredits).toBe(true);
    expect(isDraftOverrideEligibleStatus(res4.evaluations[0]!.status, res4.evaluations[0]!.hasProtectedCredits)).toBe(false);

    const readiness4 = evaluateUsageReadiness({
      provider: "codex-plus",
      model: "gpt-6.3-astra",
      reports: [zeroCreditsReport],
      nowMs: NOW,
      providerMeta: plusMeta,
      weeklyCutoffPct: 98,
      sessionCutoffPct: 98,
      excludeFreePlans: true,
      allowCreditsBurn: true,
    });
    expect(readiness4.status).toBe("exhausted");

    // Protected credits cap at 98% even if caller passes weeklyCutoffPct: 100
    const readinessCapped = evaluateUsageReadiness({
      provider: "codex-plus",
      model: "gpt-6.3-astra",
      reports: [zeroCreditsReport],
      nowMs: NOW,
      providerMeta: plusMeta,
      weeklyCutoffPct: 100,
      sessionCutoffPct: 100,
      excludeFreePlans: true,
      allowCreditsBurn: true,
    });
    expect(readinessCapped.status).toBe("exhausted");

    // #6: 86400s daily-only window with Plus+credits and windowless available report are both isolated
    const dailyWindowReport: NormalizedUsageReport = {
      sourceId: "codex-plus",
      status: "available",
      planLabel: "plus",
      accountLabel: "plus@example.com",
      windows: [{ id: "daily", label: "Daily", usedPct: 10, remainingPct: 90, resetsAt: isoAfterHours(20), durationSeconds: 86400 }],
      balances: [{ id: "credits", label: "Credits", remaining: 25, unit: "credits" }],
    };
    expect(isProtectedPaidCreditsReport(dailyWindowReport)).toBe(true);
    expect(
      isProtectedPaidCreditsReport({
        sourceId: "codex-plus",
        status: "available",
        planLabel: "plus",
        windows: [],
        balances: [],
      }),
    ).toBe(true);
    expect(getCodexCreditsState({ sourceId: "codex-plus", status: "available", planLabel: "plus", windows: [], balances: [] })).toBe("absent");
    expect(getCodexCreditsState(zeroCreditsReport)).toBe("zero");

    // #14 & #15: custom slot does NOT inherit legacy default codex prevFastOn=false in hysteresis deadband,
    // AND manual billingMode="metered" on a real Plus+credits subscription still evaluates subscription Fast consistently.
    const deadbandReport: NormalizedUsageReport = {
      sourceId: "codex-plus",
      status: "available",
      planLabel: "plus",
      accountLabel: "plus@example.com",
      authStatus: "authenticated",
      windows: [
        { id: "five_hour", label: "5-hour", usedPct: 10, remainingPct: 90, resetsAt: isoAfterHours(4), durationSeconds: 18000 },
        // elapsed = 50% (84h remaining of 168h), used = 70% -> ahead = +20pp (inside +15..+25 deadband)
        { id: "weekly", label: "Weekly", usedPct: 70, remainingPct: 30, resetsAt: isoAfterHours(84), durationSeconds: 604800 },
      ],
      balances: [{ id: "credits", label: "Credits", remaining: 25, unit: "credits" }],
    };
    const res14 = resolveSmartRoute({
      route,
      policy: defaultPolicy,
      reports: [deadbandReport],
      availableProviders: new Set(["codex-plus"]),
      providerMeta: plusMeta,
      providerControls: {
        "codex-plus": { paused: false, billingMode: "metered", allowCreditsBurn: false, note: "" },
      },
      codexFastPrevState: false,
      codexFastPrevStateByProvider: { codex: false },
      nowMs: NOW,
    });
    expect(res14.ok).toBe(true);
    if (res14.ok) {
      expect(res14.winner.codexFast?.fastOn).toBe(true);
    }
  });

  test("Cross-family review #3, #5, #8, #9, #10, #11: omitted balances, direct-probe zero precedence, account switch purge, direct-probe ID mismatch, email/anon safety, and disposed reload race", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sr-rv-cache-"));
    try {
      let currentNow = NOW;

      // #3: omitted `balances` retains `knownCreditsProviders`; explicit zero clears it
      let phase3 = 0;
      const cache3 = new SmartRouterUsageCache({
        statePath: join(dir, "state3.json"),
        homeOverride: dir,
        now: () => currentNow,
        probeUsage: async () => {
          if (phase3 === 0) {
            return [
              {
                sourceId: "codex",
                status: "available",
                planLabel: "plus",
                windows: [{ id: "weekly", label: "Weekly", usedPct: 100, remainingPct: 0, resetsAt: isoAfterHours(100), durationSeconds: 604800 }],
                balances: [{ id: "credits", label: "Credits", remaining: 20, unit: "credits" }],
              },
            ];
          }
          if (phase3 === 1) {
            return [
              {
                sourceId: "codex",
                status: "available",
                planLabel: "plus",
                windows: [{ id: "weekly", label: "Weekly", usedPct: 100, remainingPct: 0, resetsAt: isoAfterHours(100), durationSeconds: 604800 }],
                balances: [],
              },
            ];
          }
          return [
            {
              sourceId: "codex",
              status: "available",
              planLabel: "plus",
              windows: [{ id: "weekly", label: "Weekly", usedPct: 100, remainingPct: 0, resetsAt: isoAfterHours(100), durationSeconds: 604800 }],
              balances: [{ id: "credits", label: "Credits", remaining: 0, unit: "credits" }],
            },
          ];
        },
        readDisabledProviders: async () => new Set(),
        readProviderMetaResult: async () => ({ readError: false, meta: [] }),
        probeExtendedProfiles: async () => [],
      });
      await cache3.refreshUsage(null, { forceRefresh: true });
      expect((await cache3.getKnownCreditsProviders()).has("codex")).toBe(true);
      phase3 = 1;
      await cache3.refreshUsage(null, { forceRefresh: true });
      expect((await cache3.getKnownCreditsProviders()).has("codex")).toBe(true);
      phase3 = 2;
      await cache3.refreshUsage(null, { forceRefresh: true });
      expect((await cache3.getKnownCreditsProviders()).has("codex")).toBe(false);

      // #5: normal refresh after TTL expiry cannot resurrect CLI 100 credits after direct probe confirmed 0
      const slotDir5 = join(dir, ".ai-accounts/codex/slot5");
      await mkdir(slotDir5, { recursive: true, mode: 0o700 });
      await chmod(slotDir5, 0o700);
      await writeFile(
        join(slotDir5, "auth.json"),
        JSON.stringify({
          tokens: {
            account_id: "acct-slot5",
            id_token: makeFakeJwt({ email: "slot5@example.com" }),
          },
        }),
        "utf8",
      );
      const slot5Meta: ProviderRuntimeMeta = {
        id: "codex-slot5",
        label: "Codex · slot5",
        extendsProvider: "codex",
        baseFamily: "codex",
        enabled: true,
        isCustomProfile: true,
        billingMode: "subscription",
        hasApiKeyEnv: false,
        baseUrlHost: null,
        isolatedHomePath: slotDir5,
        authStatus: "authenticated",
        accountLabel: "slot5@example.com",
      };
      let directProbeCalls5 = 0;
      const cache5 = new SmartRouterUsageCache({
        statePath: join(dir, "state5.json"),
        homeOverride: dir,
        now: () => currentNow,
        probeUsage: async () =>
          parseCliUsageJsonForTest(
            JSON.stringify([
              {
                id: "codex:acct-slot5",
                sourceId: "codex",
                account: { label: "slot5@example.com" },
                report: {
                  status: "available",
                  planLabel: "plus",
                  windows: [{ id: "weekly", usedPct: 100, remainingPct: 0, durationSeconds: 604800 }],
                  balances: [{ id: "credits", remaining: 100, unit: "credits" }],
                },
              },
            ]),
          ) ?? [],
        readDisabledProviders: async () => new Set(),
        readProviderMetaResult: async () => ({ readError: false, meta: [slot5Meta] }),
        probeExtendedProfiles: async (_meta, availableIds) => {
          if (availableIds.has("codex-slot5")) return [];
          directProbeCalls5++;
          return [
            attachProbedAccountId(
              {
                sourceId: "codex-slot5",
                status: "available",
                planLabel: "plus",
                accountLabel: "slot5@example.com",
                authStatus: "authenticated",
                windows: [{ id: "weekly", label: "Weekly", usedPct: 100, remainingPct: 0, resetsAt: isoAfterHours(100), durationSeconds: 604800 }],
                balances: [{ id: "credits", label: "Credits", remaining: 0, unit: "credits" }],
              },
              "acct-slot5",
            ),
          ];
        },
      });
      const r5Force = await cache5.refreshUsage(null, { forceRefresh: true });
      expect(r5Force.find((r) => r.sourceId === "codex-slot5")?.balances[0]?.remaining).toBe(0);
      // Advance clock beyond fresh TTL and run normal non-forced refresh
      currentNow += 5 * 60_000;
      const r5Normal = await cache5.refreshUsage(null, { forceRefresh: false });
      expect(directProbeCalls5).toBeGreaterThanOrEqual(2);
      expect(r5Normal.find((r) => r.sourceId === "codex-slot5")?.balances[0]?.remaining).toBe(0);

      // #8: account switch from A -> B drops stale A CLI report AND purges A's cached report
      const defaultDir8 = join(dir, ".codex");
      await mkdir(defaultDir8, { recursive: true });
      await writeFile(
        join(defaultDir8, "auth.json"),
        JSON.stringify({ tokens: { account_id: "acct-A", id_token: makeFakeJwt({ email: "a@example.com" }) } }),
        "utf8",
      );
      const cache8 = new SmartRouterUsageCache({
        statePath: join(dir, "state8.json"),
        homeOverride: dir,
        now: () => currentNow,
        probeUsage: async () =>
          parseCliUsageJsonForTest(
            JSON.stringify([
              {
                id: "codex:acct-A",
                sourceId: "codex",
                account: { label: "a@example.com" },
                report: {
                  status: "available",
                  planLabel: "plus",
                  windows: [{ id: "weekly", usedPct: 10, remainingPct: 90, durationSeconds: 604800 }],
                  balances: [{ id: "credits", remaining: 50, unit: "credits" }],
                },
              },
            ]),
          ) ?? [],
        readDisabledProviders: async () => new Set(),
        readProviderMetaResult: async () => ({ readError: false, meta: [] }),
        probeExtendedProfiles: async () => [],
      });
      const beforeSwitch = await cache8.refreshUsage(null, { forceRefresh: true });
      expect(beforeSwitch.length).toBe(1);
      // Switch local auth to Account B while CLI still returns stale Account A
      await writeFile(
        join(defaultDir8, "auth.json"),
        JSON.stringify({ tokens: { account_id: "acct-B", id_token: makeFakeJwt({ email: "b@example.com" }) } }),
        "utf8",
      );
      const afterSwitch = await cache8.refreshUsage(null, { forceRefresh: true });
      expect(afterSwitch.filter((r) => r.sourceId === "codex").length).toBe(0);

      // #9: direct probe returning accountId B on slot with local accountId A is rejected instead of relabeled to A
      const cache9 = new SmartRouterUsageCache({
        statePath: join(dir, "state9.json"),
        homeOverride: dir,
        now: () => currentNow,
        probeUsage: async () =>
          parseCliUsageJsonForTest(
            JSON.stringify([
              {
                id: "codex:acct-slot5",
                sourceId: "codex",
                account: { label: "slot5@example.com" },
                report: {
                  status: "available",
                  planLabel: "plus",
                  windows: [{ id: "weekly", usedPct: 100, remainingPct: 0, durationSeconds: 604800 }],
                  balances: [{ id: "credits", remaining: 0, unit: "credits" }],
                },
              },
            ]),
          ) ?? [],
        readDisabledProviders: async () => new Set(),
        readProviderMetaResult: async () => ({ readError: false, meta: [slot5Meta] }),
        probeExtendedProfiles: async () => [
          attachProbedAccountId(
            {
              sourceId: "codex-slot5",
              status: "available",
              planLabel: "plus",
              accountLabel: "slot5@example.com",
              authStatus: "authenticated",
              windows: [{ id: "weekly", label: "Weekly", usedPct: 100, remainingPct: 0, resetsAt: isoAfterHours(100), durationSeconds: 604800 }],
              balances: [{ id: "credits", label: "Credits", remaining: 100, unit: "credits" }],
            },
            "acct-OTHER-B",
          ),
        ],
      });
      const r9 = await cache9.refreshUsage(null, { forceRefresh: true });
      expect(r9.find((r) => r.sourceId === "codex-slot5")).toBeUndefined();

      // #10: two Claude orgs sharing an email drop ambiguous email-only report; unreadable custom slot blocks anon fallback
      const claudeOrg1 = join(dir, ".ai-accounts/claude/org1");
      const claudeOrg2 = join(dir, ".ai-accounts/claude/org2");
      await mkdir(claudeOrg1, { recursive: true, mode: 0o700 });
      await chmod(claudeOrg1, 0o700);
      await mkdir(claudeOrg2, { recursive: true, mode: 0o700 });
      await chmod(claudeOrg2, 0o700);
      await writeFile(
        join(claudeOrg1, ".claude.json"),
        JSON.stringify({ oauthAccount: { accountUuid: "u1", organizationUuid: "o1", emailAddress: "shared@example.com" } }),
        "utf8",
      );
      await writeFile(
        join(claudeOrg2, ".claude.json"),
        JSON.stringify({ oauthAccount: { accountUuid: "u1", organizationUuid: "o2", emailAddress: "shared@example.com" } }),
        "utf8",
      );
      const cache10 = new SmartRouterUsageCache({
        statePath: join(dir, "state10.json"),
        homeOverride: dir,
        now: () => currentNow,
        probeUsage: async () => [
          {
            sourceId: "claude",
            status: "available",
            planLabel: "max",
            accountLabel: "shared@example.com",
            windows: [{ id: "seven_day", label: "Weekly", usedPct: 20, remainingPct: 80, resetsAt: isoAfterHours(90), durationSeconds: 604800 }],
            balances: [],
          },
        ],
        readDisabledProviders: async () => new Set(),
        readProviderMetaResult: async () => ({
          readError: false,
          meta: [
            {
              id: "claude-org1",
              label: "Claude · org1",
              extendsProvider: "claude",
              baseFamily: "claude",
              enabled: true,
              isCustomProfile: true,
              billingMode: "subscription",
              hasApiKeyEnv: false,
              baseUrlHost: null,
              isolatedHomePath: claudeOrg1,
              authStatus: "authenticated",
              accountLabel: null,
            },
            {
              id: "claude-org2",
              label: "Claude · org2",
              extendsProvider: "claude",
              baseFamily: "claude",
              enabled: true,
              isCustomProfile: true,
              billingMode: "subscription",
              hasApiKeyEnv: false,
              baseUrlHost: null,
              isolatedHomePath: claudeOrg2,
              authStatus: "authenticated",
              accountLabel: null,
            },
          ],
        }),
        probeExtendedProfiles: async () => [],
      });
      const r10 = await cache10.refreshUsage(null, { forceRefresh: true });
      expect(r10.filter((r) => r.sourceId.startsWith("claude")).length).toBe(0);

      // #11: disposed old instance finishing after new instance saved cannot overwrite newer persisted state
      const sharedStatePath = join(dir, "reload-state.json");
      const oldProbeStarted = Promise.withResolvers<void>();
      const resumeOldProbe = Promise.withResolvers<void>();
      const oldCache = new SmartRouterUsageCache({
        statePath: sharedStatePath,
        homeOverride: dir,
        now: () => currentNow,
        probeUsage: async () => {
          oldProbeStarted.resolve();
          await resumeOldProbe.promise;
          return [
            {
              sourceId: "codex",
              status: "available",
              planLabel: "plus",
              windows: [{ id: "weekly", label: "Weekly", usedPct: 10, remainingPct: 90, resetsAt: isoAfterHours(90), durationSeconds: 604800 }],
              balances: [{ id: "credits", label: "Credits", remaining: 0, unit: "credits" }],
            },
          ];
        },
        readDisabledProviders: async () => new Set(),
        readProviderMetaResult: async () => ({ readError: false, meta: [] }),
        probeExtendedProfiles: async () => [],
      });
      const oldPending = oldCache.refreshUsage(null, { forceRefresh: true });
      await oldProbeStarted.promise;
      oldCache.dispose();

      const newCache = new SmartRouterUsageCache({
        statePath: sharedStatePath,
        homeOverride: dir,
        now: () => currentNow,
        probeUsage: async () => [
          {
            sourceId: "codex-free",
            status: "available",
            planLabel: "free",
            windows: [{ id: "2592000s", label: "30d", usedPct: 0, remainingPct: 100, resetsAt: isoAfterHours(700), durationSeconds: 2592000 }],
            balances: [{ id: "credits", label: "Credits", remaining: 500, unit: "credits" }],
          },
        ],
        readDisabledProviders: async () => new Set(),
        readProviderMetaResult: async () => ({ readError: false, meta: [] }),
        probeExtendedProfiles: async () => [],
      });
      try {
        await newCache.refreshUsage(null, { forceRefresh: true });
        await waitForPersistedProtectedProviders(sharedStatePath, ["codex-free"]);
      } finally {
        resumeOldProbe.resolve();
        await oldPending;
      }
      const diskAfter = JSON.parse(await readFile(sharedStatePath, "utf8")) as { protectedProviders?: string[] };
      expect(diskAfter.protectedProviders).toContain("codex-free");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("Cross-family review #7 & #13: live config re-read after create-hook await and error-retry blocks cold-cache/conflicting/zero-credits sends", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sr-rv-hook-"));
    try {
      // #13: revoking allowCreditsBurn while usage probe is in-flight blocks the in-flight create
      let liveConfig = smartRouterSettingsSchema.parse({
        routes: [
          {
            id: "bug",
            name: "Bug",
            strategy: "priority",
            candidates: [{ provider: "codex", model: "gpt-6.3-astra", tier: "primary" }],
          },
        ],
        providerControls: {
          codex: { paused: false, billingMode: "auto", allowCreditsBurn: true, note: "" },
        },
      });
      let releaseProbe!: () => void;
      let notifyProbeStarted!: () => void;
      const probeStarted = new Promise<void>((r) => {
        notifyProbeStarted = r;
      });
      const hookCache = new SmartRouterUsageCache({
        statePath: join(dir, "hook-state.json"),
        homeOverride: dir,
        now: () => NOW,
        probeUsage: async () => {
          notifyProbeStarted();
          await new Promise<void>((r) => {
            releaseProbe = r;
          });
          return [
            {
              sourceId: "codex",
              status: "available",
              planLabel: "plus",
              windows: [{ id: "weekly", label: "Weekly", usedPct: 100, remainingPct: 0, resetsAt: isoAfterHours(100), durationSeconds: 604800 }],
              balances: [{ id: "credits", label: "Credits", remaining: 20, unit: "credits" }],
            },
          ];
        },
        readDisabledProviders: async () => new Set(),
        readProviderMetaResult: async () => ({ readError: false, meta: [] }),
        probeExtendedProfiles: async () => [],
      });
      const fakePaseo = {
        providers: {
          snapshot: async () => ({
            providers: [{ provider: "codex", label: "Codex", available: true, enabled: true }],
          }),
        },
      };
      const createPromise = handleAgentCreateBefore(
        {
          request: {
            workspaceId: "wks_1",
            config: { provider: "smart-router", model: "bug", title: "Mid-flight revoke" },
          },
        } as never,
        {
          paseo: fakePaseo as never,
          getConfig: () => liveConfig,
          usageCache: hookCache,
          decisionLog: new DecisionLogStore(join(dir, "decisions.json")),
          now: () => NOW,
        },
      );
      await probeStarted;
      // Revoke allowCreditsBurn BEFORE probe returns
      liveConfig = {
        ...liveConfig,
        providerControls: {
          codex: { paused: false, billingMode: "auto", allowCreditsBurn: false, note: "" },
        },
      };
      releaseProbe();
      await expect(createPromise).rejects.toThrow();

      // #7: ErrorRetryCoordinator must refresh cold cache and block send on exhausted credits-bearing
      // account (even when excludeFreePlans=false or allowCreditsBurn=true with credits=0) AND on conflicting Claude reports
      let sendCalls = 0;
      let retryProbeCalls = 0;
      let codexZeroCreditsMode = false;
      const retryCache = new SmartRouterUsageCache({
        statePath: join(dir, "retry-state.json"),
        homeOverride: dir,
        now: () => NOW,
        probeUsage: async () => {
          retryProbeCalls++;
          return [
            {
              sourceId: "codex",
              status: "available",
              planLabel: "plus",
              windows: [{ id: "weekly", label: "Weekly", usedPct: 100, remainingPct: 0, resetsAt: isoAfterHours(100), durationSeconds: 604800 }],
              balances: [{ id: "credits", label: "Credits", remaining: codexZeroCreditsMode ? 0 : 25, unit: "credits" }],
            },
            {
              sourceId: "claude",
              status: "available",
              planLabel: "pro",
              accountLabel: "a@example.com",
              windows: [{ id: "seven_day", label: "Weekly", usedPct: 10, remainingPct: 90, resetsAt: isoAfterHours(100), durationSeconds: 604800 }],
              balances: [],
            },
            {
              sourceId: "claude",
              status: "available",
              planLabel: "max",
              accountLabel: "b@example.com",
              windows: [{ id: "seven_day", label: "Weekly", usedPct: 10, remainingPct: 90, resetsAt: isoAfterHours(100), durationSeconds: 604800 }],
              balances: [],
            },
          ];
        },
        readDisabledProviders: async () => new Set(),
        readProviderMetaResult: async () => ({ readError: false, meta: [] }),
        probeExtendedProfiles: async () => [],
      });
      let retryConfig = smartRouterSettingsSchema.parse({
        policy: { excludeFreePlans: false },
        recovery: { enabled: true, errorRetryEnabled: true },
        providerControls: {
          codex: { paused: false, billingMode: "auto", allowCreditsBurn: false, note: "" },
        },
      });
      const coordinator = new ErrorRetryCoordinator(
        { reportFailure: async () => {} } as never,
        {
          handlingFailure: () => false,
          isEnabled: () => true,
          getConfig: () => retryConfig,
          usageCache: retryCache,
          now: () => NOW,
          indexPath: join(dir, "er.json"),
          legacyIndexPath: join(dir, "legacy-er.json"),
          checkDiskFreeBytes: async () => 10_000_000_000,
        },
      );
      const makeAgentFixture = (provider: string, idSuffix: string) => {
        const model = provider === "codex" ? "gpt-6.3-astra" : "claude-opus-5-5";
        const meta: Record<string, unknown> = {};
        const agent = {
          id: `agt_${idSuffix}`,
          provider,
          model,
          parentAgentId: null,
          workspaceId: "wks_1",
          title: "Retry test",
          cwd: dir,
          status: "idle",
          attentionReason: "finished",
          background: false,
          activeTurn: null,
          archivedAt: null,
          labels: {},
          metadata: meta,
          lastUserMessageAt: new Date(NOW - 5_000).toISOString(),
        };
        const entries = [
          { turnId: "t1", item: { type: "user_message", text: "work" } },
          { turnId: "t1", item: { type: "assistant_message", text: "" } },
        ];
        return {
          agent,
          meta,
          handle: {
            refresh: async () => ({ agent: { ...agent, metadata: { ...meta } } }),
            setMetadata: async (patch: Record<string, unknown>) => Object.assign(meta, patch),
            timeline: { refetch: async () => ({ entries }) },
            send: async () => {
              sendCalls++;
            },
          },
        };
      };
      const fixtures: Record<string, ReturnType<typeof makeAgentFixture>> = {
        "agt_codex": makeAgentFixture("codex", "codex"),
        "agt_claude": makeAgentFixture("claude", "claude"),
        "agt_codex-zero": makeAgentFixture("codex", "codex-zero"),
      };
      const retryPaseo = {
        agents: {
          ref: (id: string) => fixtures[id]?.handle,
        },
        workspaces: {
          ref: () => ({ refresh: async () => ({ id: "wks_1", background: false }) }),
        },
      };
      // Create genuine retry jobs via onTurnAfter, then trigger them end-to-end
      await coordinator.onTurnAfter(
        {
          agent: fixtures.agt_codex!.agent as never,
          turnId: "t1",
          outcome: { kind: "failed", error: { message: "HTTP 503: upstream service unavailable" } },
        },
        retryPaseo as never,
      );
      const codexJob = readAgentErrorRetryState(fixtures.agt_codex!.meta);
      expect(codexJob).not.toBeNull();
      // Cold cache: codex must trigger refresh and NOT send even when excludeFreePlans=false
      const sentCodex = await coordinator.triggerNow(
        { agentId: "agt_codex", jobId: codexJob!.jobId },
        retryPaseo as never,
      );
      expect(sentCodex.triggered).toBe(false);
      expect(retryProbeCalls).toBeGreaterThanOrEqual(1);

      // Conflicting duplicate Claude reports must NOT send
      await coordinator.onTurnAfter(
        {
          agent: fixtures.agt_claude!.agent as never,
          turnId: "t1",
          outcome: { kind: "failed", error: { message: "HTTP 503: upstream service unavailable" } },
        },
        retryPaseo as never,
      );
      const claudeJob = readAgentErrorRetryState(fixtures.agt_claude!.meta);
      expect(claudeJob).not.toBeNull();
      const sentClaude = await coordinator.triggerNow(
        { agentId: "agt_claude", jobId: claudeJob!.jobId },
        retryPaseo as never,
      );
      expect(sentClaude.triggered).toBe(false);

      // #4: allowCreditsBurn=true with credits=0 and weekly=100% must ALSO NOT send
      codexZeroCreditsMode = true;
      retryConfig = smartRouterSettingsSchema.parse({
        policy: { excludeFreePlans: true },
        recovery: { enabled: true, errorRetryEnabled: true },
        providerControls: {
          codex: { paused: false, billingMode: "auto", allowCreditsBurn: true, note: "" },
        },
      });
      await retryCache.refreshUsage(retryPaseo as never, { forceRefresh: true });
      await coordinator.onTurnAfter(
        {
          agent: fixtures["agt_codex-zero"]!.agent as never,
          turnId: "t1",
          outcome: { kind: "failed", error: { message: "HTTP 503: upstream service unavailable" } },
        },
        retryPaseo as never,
      );
      const zeroJob = readAgentErrorRetryState(fixtures["agt_codex-zero"]!.meta);
      expect(zeroJob).not.toBeNull();
      const sentZero = await coordinator.triggerNow(
        { agentId: "agt_codex-zero", jobId: zeroJob!.jobId },
        retryPaseo as never,
      );
      expect(sentZero.triggered).toBe(false);
      expect(sendCalls).toBe(0);
      coordinator.dispose();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
