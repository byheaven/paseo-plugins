import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProviderRuntimeMeta } from "../shared/provider-family";
import { smartRouterSettingsSchema } from "../shared/settings";
import {
  getCodexCreditsState,
  hasPaidSubscriptionCredits,
  isProtectedPaidCreditsReport,
  isSparkQuotaWindow,
  isSparkRateLimitBucket,
  isSpecialtyQuotaWindow,
  type NormalizedUsageReport,
} from "../shared/usage-types";
import {
  CodexResetCreditReminderCoordinator,
  planResetCreditReminders,
} from "./codex-reset-credit-reminders";
import {
  parseCodexAdditionalRateLimitWindows,
  parseCodexResetCreditsSummary,
} from "./engine-profile-probes";
import { SmartRouterUsageCache } from "./usage-cache";

const NOW = Date.parse("2026-12-27T04:00:00.000Z");
const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {});
  }
});

describe("Codex reset credits & non-Spark rateLimitsByLimitId parsers", () => {
  test("parses available unexpired reset credits, drops redeemed/expired, preserves null vs [], and never touches paid credits state", () => {
    const expFutureSec = Math.floor((NOW + 48 * 3_600_000) / 1000);
    const expPastSec = Math.floor((NOW - 3_600_000) / 1000);

    const parsed = parseCodexResetCreditsSummary(
      {
        availableCount: 2,
        credits: [
          {
            id: "secret-backend-credit-id-1",
            resetType: "codexRateLimits",
            status: "available",
            grantedAt: Math.floor((NOW - 24 * 3_600_000) / 1000),
            expiresAt: expFutureSec,
            title: "Free limit reset",
            description: "Resets 5h and weekly limits",
          },
          {
            id: "secret-backend-credit-id-2",
            resetType: "codexRateLimits",
            status: "available",
            grantedAt: Math.floor((NOW - 48 * 3_600_000) / 1000),
            expiresAt: expPastSec,
            title: "Expired credit",
            description: null,
          },
          {
            id: "secret-backend-credit-id-3",
            resetType: "codexRateLimits",
            status: "redeemed",
            grantedAt: Math.floor((NOW - 72 * 3_600_000) / 1000),
            expiresAt: expFutureSec,
            title: "Used credit",
            description: null,
          },
        ],
      },
      NOW,
    );

    expect(parsed).toEqual({
      availableCount: 1,
      credits: [
        {
          resetType: "codexRateLimits",
          grantedAt: new Date(Math.floor((NOW - 24 * 3_600_000) / 1000) * 1000).toISOString(),
          expiresAt: new Date(expFutureSec * 1000).toISOString(),
          title: "Free limit reset",
          description: "Resets 5h and weekly limits",
        },
      ],
      earliestExpiresAt: new Date(expFutureSec * 1000).toISOString(),
    });
    // Opaque backend credit ID must never leak into serialized summary.
    expect(JSON.stringify(parsed)).not.toContain("secret-backend-credit-id");

    // Preserve null vs [] distinction.
    expect(parseCodexResetCreditsSummary({ availableCount: 3, credits: null }, NOW)).toEqual({
      availableCount: 3,
      credits: null,
      earliestExpiresAt: null,
    });
    expect(parseCodexResetCreditsSummary({ availableCount: 0, credits: [] }, NOW)).toEqual({
      availableCount: 0,
      credits: [],
      earliestExpiresAt: null,
    });

    // Paid credits guards & free-plan detection must ignore free resetCredits and 30d specialty windows.
    const report: NormalizedUsageReport = {
      sourceId: "codex",
      status: "available",
      planLabel: "prolite",
      observedAt: new Date(NOW).toISOString(),
      windows: [
        { id: "weekly", label: "Weekly", usedPct: 20, remainingPct: 80, resetsAt: null, durationSeconds: 7 * 86_400 },
        { id: "5h", label: "5h", usedPct: 10, remainingPct: 90, resetsAt: null, durationSeconds: 5 * 3_600 },
        { id: "code_review:2592000s", label: "Code Review · 30d", usedPct: 0, remainingPct: 100, resetsAt: null, durationSeconds: 30 * 86_400 },
      ],
      balances: [],
      resetCredits: parsed,
    };
    expect(getCodexCreditsState(report)).toBe("absent");
    expect(hasPaidSubscriptionCredits(report)).toBe(false);
    expect(isProtectedPaidCreditsReport(report)).toBe(false);
  });

  test("filters out ALL Spark limits (including codex_bengalfox) while preserving non-Spark specialty buckets", () => {
    expect(isSparkRateLimitBucket({ limitId: "codex_bengalfox" })).toBe(true);
    expect(isSparkRateLimitBucket({ limitName: "GPT-5.3-Codex-Spark" })).toBe(true);
    expect(isSparkRateLimitBucket({ normalModelSlug: "gpt-5.3-codex-spark" })).toBe(true);
    expect(isSparkQuotaWindow({ id: "codex_spark:5h", label: "Spark 5h" })).toBe(true);
    expect(isSparkQuotaWindow({ id: "code_review:weekly", label: "Code Review · Weekly" })).toBe(false);

    const windows = parseCodexAdditionalRateLimitWindows({
      codex: {
        limitId: "codex",
        limitName: "Codex",
        primary: { usedPercent: 15, windowDurationMins: 300, resetsAt: 1798500000 },
      },
      codex_bengalfox: {
        limitId: "special",
        limitName: "Internal Special",
        primary: { usedPercent: 50, windowDurationMins: 300, resetsAt: 1798500000 },
      },
      custom_spark: {
        limitId: "codex-spark-fast",
        limitName: "Codex Spark",
        primary: { usedPercent: 20, windowDurationMins: 300, resetsAt: 1798500000 },
      },
      code_review: {
        limitId: "code_review",
        limitName: "Code Review",
        secondary: { usedPercent: 25, windowDurationMins: 10080, resetsAt: 1798900000 },
      },
    });

    expect(windows).toHaveLength(1);
    expect(windows[0]!.id).toBe("code_review:weekly");
    expect(windows[0]!.label).toBe("Code Review · Weekly");
    expect(isSpecialtyQuotaWindow(windows[0]!)).toBe(true);
  });
});

describe("SmartRouterUsageCache Codex extras attribution & Spark filtering", () => {
  test("attaches account-matched resetCredits and non-Spark specialty windows while discarding accountId mismatch", async () => {
    const dir = await makeTempDir("codex-extras-cache-");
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
        accountLabel: "user@example.com",
      },
    ];

    const makeCache = (probedAccountId: string | null, baseAccountId: string | null = "acct-good") =>
      new SmartRouterUsageCache({
        statePath: join(dir, `state-${probedAccountId ?? "none"}-${baseAccountId ?? "nobase"}.json`),
        now: () => NOW,
        readProviderMeta: async () => meta,
        probeUsage: async () => [
          {
            sourceId: "codex",
            status: "available",
            planLabel: "prolite",
            accountLabel: "user@example.com",
            observedAt: new Date(NOW).toISOString(),
            windows: [
              { id: "weekly", label: "Weekly", usedPct: 30, remainingPct: 70, resetsAt: null, durationSeconds: 7 * 86_400 },
              { id: "codex_bengalfox:5h", label: "Codex Spark 5h", usedPct: 80, remainingPct: 20, resetsAt: null, durationSeconds: 5 * 3_600 },
            ],
            balances: [{ id: "credits", label: "Credits", remaining: 0, unit: "credits" }],
            ...(baseAccountId ? { _accountId: baseAccountId } : {}),
          } as NormalizedUsageReport,
        ],
        probeExtendedProfiles: async () => [],
        probeCodexExtras: async () => [
          {
            sourceId: "codex",
            accountId: probedAccountId,
            resetCredits: {
              availableCount: 1,
              credits: [
                {
                  resetType: "codexRateLimits",
                  grantedAt: null,
                  expiresAt: new Date(NOW + 20 * 3_600_000).toISOString(),
                  title: "Free reset",
                  description: null,
                },
              ],
              earliestExpiresAt: new Date(NOW + 20 * 3_600_000).toISOString(),
            },
            additionalWindows: [
              { id: "code_review:weekly", label: "Code Review · Weekly", usedPct: 10, remainingPct: 90, resetsAt: null, durationSeconds: 7 * 86_400 },
              { id: "codex_spark:5h", label: "Spark · 5h", usedPct: 90, remainingPct: 10, resetsAt: null, durationSeconds: 5 * 3_600 },
            ],
            observedAt: new Date(NOW).toISOString(),
          },
        ],
      });

    // Matching accountId overlays asynchronously without blocking refreshUsage, stripping Spark everywhere.
    const goodCache = makeCache("acct-good", "acct-good");
    await goodCache.refreshUsage(null, { forceRefresh: true });
    await goodCache.waitForCodexExtras();
    const goodReports = goodCache.peekReports();
    expect(goodReports).toHaveLength(1);
    expect(goodReports[0]!.resetCredits?.availableCount).toBe(1);
    expect(goodReports[0]!.windows.map((w) => w.id)).toEqual(["weekly", "code_review:weekly"]);
    goodCache.dispose();

    // Missing base accountId or mismatched probed accountId discards extras safely.
    const badCache = makeCache("acct-other", "acct-good");
    await badCache.refreshUsage(null, { forceRefresh: true });
    await badCache.waitForCodexExtras();
    const badReports = badCache.peekReports();
    expect(badReports[0]!.resetCredits).toBeUndefined();
    expect(badReports[0]!.windows.map((w) => w.id)).toEqual(["weekly"]);
    badCache.dispose();

    const noBaseIdCache = makeCache("acct-good", null);
    await noBaseIdCache.refreshUsage(null, { forceRefresh: true });
    await noBaseIdCache.waitForCodexExtras();
    expect(noBaseIdCache.peekReports()[0]!.resetCredits).toBeUndefined();
    noBaseIdCache.dispose();
  });
});

describe("CodexResetCreditReminderCoordinator", () => {
  const providerMeta: ProviderRuntimeMeta[] = [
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
      accountLabel: null,
    },
  ];

  test("aggregates same-expiry credits, skips 72h on late <=24h refresh, stays silent on 0/null expiry, and dedupes crash-safely across reloads", async () => {
    const dir = await makeTempDir("codex-rem-");
    const ledgerPath = join(dir, "reminders.json");
    let nowMs = NOW;
    const exp18h = new Date(NOW + 18 * 3_600_000).toISOString();
    const exp50h = new Date(NOW + 50 * 3_600_000).toISOString();

    const sent: Array<{ text: string; messageId?: string }> = [];
    const fakePaseo = {
      hosts: { list: async () => ({ self: { serverId: "srv-m4" }, hosts: [] }) },
      agents: {
        ref: (id: string) => ({
          refresh: async () => ({
            agent: {
              id,
              title: "Flow",
              status: "idle",
              archivedAt: null,
              labels: { "paseo-bots.bot": "flow" },
            },
          }),
          send: async (text: string, opts?: { messageId?: string }) => {
            sent.push({ text, messageId: opts?.messageId });
          },
        }),
      },
    } as never;

    const cfg = smartRouterSettingsSchema.parse({
      recovery: {
        quotaRebound: {
          managerTargets: [{ botMatch: "Flow", agentId: "bot-flow", serverId: "srv-m4" }],
        },
      },
    });

    // Silent when availableCount=0 or expiresAt=null.
    expect(
      planResetCreditReminders({
        reports: [
          {
            sourceId: "codex",
            status: "available",
            planLabel: "prolite",
            windows: [],
            balances: [],
            resetCredits: {
              availableCount: 1,
              credits: [{ resetType: "codexRateLimits", grantedAt: null, expiresAt: null, title: null, description: null }],
              earliestExpiresAt: null,
            },
          },
        ],
        providerMeta,
        getAccountKey: () => "acct:aaa111",
        ledger: { version: 1, entries: {} },
        nowMs,
      }),
    ).toEqual([]);

    const reports: NormalizedUsageReport[] = [
      {
        sourceId: "codex",
        status: "available",
        planLabel: "prolite",
        windows: [],
        balances: [],
        resetCredits: {
          availableCount: 3,
          credits: [
            { resetType: "codexRateLimits", grantedAt: null, expiresAt: exp18h, title: "Reset 1", description: null },
            { resetType: "codexRateLimits", grantedAt: null, expiresAt: exp18h, title: "Reset 2", description: null },
            { resetType: "codexRateLimits", grantedAt: null, expiresAt: exp50h, title: "Reset 3", description: null },
          ],
          earliestExpiresAt: exp18h,
        },
      },
    ];

    const coord1 = new CodexResetCreditReminderCoordinator({
      getConfig: () => cfg,
      getAccountKey: () => "acct:aaa111",
      getProviderMeta: () => providerMeta,
      ledgerPath,
      now: () => nowMs,
    });

    const first = await coord1.observeReports(reports, fakePaseo, nowMs);
    expect(first.sent).toBe(2); // 1 aggregated 24h reminder for 2 credits + 1 72h reminder for 50h credit
    expect(sent[0]!.text).toContain("2 张免费限额重置券");
    expect(sent[0]!.text).toContain("24 小时内到期");
    expect(sent[0]!.text).toContain("绝不会自动兑券");
    expect(sent[1]!.text).toContain("72 小时内到期");

    const ledgerStat = await stat(ledgerPath);
    expect(ledgerStat.mode & 0o777).toBe(0o600);
    const ledgerJson = JSON.parse(await readFile(ledgerPath, "utf8")) as {
      entries: Record<string, { status: string; stage: string }>;
    };
    // Late first refresh at 18h marked 72h superseded + 24h confirmed!
    expect(Object.values(ledgerJson.entries).some((e) => e.status === "superseded" && e.stage === "72h")).toBe(true);
    expect(Object.values(ledgerJson.entries).filter((e) => e.status === "confirmed")).toHaveLength(2);

    // Reloaded instance at the same time must NOT resend either reminder.
    const coord2 = new CodexResetCreditReminderCoordinator({
      getConfig: () => cfg,
      getAccountKey: () => "acct:aaa111",
      getProviderMeta: () => providerMeta,
      ledgerPath,
      now: () => nowMs,
    });
    expect((await coord2.observeReports(reports, fakePaseo, nowMs)).sent).toBe(0);

    // Advance 30h -> the 50h credit is now at 20h remaining -> fires its 24h reminder once!
    nowMs += 30 * 3_600_000;
    const second = await coord2.observeReports(reports, fakePaseo, nowMs);
    expect(second.sent).toBe(1);
    expect(sent).toHaveLength(3);
    expect(sent[2]!.text).toContain("24 小时内到期");

    coord1.dispose();
    coord2.dispose();
  });
});
