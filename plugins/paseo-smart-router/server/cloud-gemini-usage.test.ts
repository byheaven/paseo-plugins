import { afterEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { smartRouterSettingsSchema, type SmartRouterConfig } from "../shared/settings";
import {
  CLOUD_GEMINI_USAGE_SOURCE_ID,
  CloudGeminiUsageCollector,
  isEgoBrowserProfileSpec,
  isForbiddenBravePath,
  parseCloudGeminiGraphqlResponse,
  probeCloudGeminiViaCdp,
  probeCloudGeminiViaEgo,
  readLoopbackDevToolsPort,
  validateSafeChromeProfileDir,
  type CloudGeminiSnapshot,
} from "./cloud-gemini-usage";
import { createCloudGeminiUsageSource } from "./cloud-gemini-usage-source";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe("parseCloudGeminiGraphqlResponse", () => {
  test("extracts GXU_FIVE_HOURLY and GXU_WEEKLY pools from XSSI-prefixed GraphQL response and ignores extra-usage siblings", () => {
    const body = `)]}'\n${JSON.stringify([
      {
        data: {
          viewer: {
            if_can_see_usage_limits: {
              rpcs: {
                getUsageInfo: {
                  subscriptionTier: "TIER2",
                  pools: [
                    {
                      poolType: "GXU_FIVE_HOURLY",
                      percentageUsed: 0.42,
                      gxu: { windowRefreshesAt: "2026-12-28T05:00:00Z" },
                    },
                    {
                      poolType: "GXU_WEEKLY",
                      percentageUsed: 0.185,
                      gxu: { windowRefreshesAt: "2026-12-30T12:00:00Z" },
                    },
                  ],
                },
              },
            },
            if_extra_usage_enabled: {
              rpcs: {
                getExtraUsageCredits: { remainingCredits: 500 },
              },
            },
          },
        },
      },
    ])}`;

    const parsed = parseCloudGeminiGraphqlResponse(body);
    expect(parsed).toEqual({
      kind: "ok",
      planLabel: "Ultra",
      fiveHourly: { usedPct: 42, remainingPct: 58, resetsAt: "2026-12-28T05:00:00.000Z" },
      weekly: { usedPct: 18.5, remainingPct: 81.5, resetsAt: "2026-12-30T12:00:00.000Z" },
      accountFingerprint: null,
    });
  });

  test("classifies gRPC code 7/16 null viewer limits as auth_denied_ambiguous and HTML as auth_required", () => {
    const denied = `)]}'\n${JSON.stringify([
      {
        data: { viewer: { if_can_see_usage_limits: null } },
        errors: [
          {
            path: ["viewer", "if_can_see_usage_limits"],
            extensions: { status: { code: 7 } },
          },
        ],
      },
    ])}`;
    expect(parseCloudGeminiGraphqlResponse(denied)).toEqual({ kind: "auth_denied_ambiguous" });
    expect(parseCloudGeminiGraphqlResponse("<html>Sign in</html>")).toEqual({
      kind: "auth_required",
    });
  });

  test("never fabricates 0% usage on schema drift or missing pools", () => {
    expect(parseCloudGeminiGraphqlResponse(`)]}'\n${JSON.stringify([{ data: { viewer: {} } }])}`)).toEqual(
      { kind: "schema_drift" },
    );
    const emptyPools = `)]}'\n${JSON.stringify([
      {
        data: {
          viewer: {
            if_can_see_usage_limits: {
              rpcs: { getUsageInfo: { pools: [] } },
            },
          },
        },
      },
    ])}`;
    expect(parseCloudGeminiGraphqlResponse(emptyPools)).toEqual({ kind: "no_windows" });
  });
});

describe("Chrome profile safety & DevToolsActivePort validation", () => {
  test("rejects Brave Browser / Brave Origin paths, symlinks, and paths escaping HOME", async () => {
    const fakeHome = await makeTempDir("cg-home-");
    const outside = await makeTempDir("cg-outside-");
    const validProfile = join(fakeHome, ".local", "share", "agent-chrome", "profile");
    const braveProfile = join(fakeHome, "Library", "Application Support", "BraveSoftware", "Brave-Origin");
    const symToValid = join(fakeHome, "chrome-link");
    const aliasParent = join(fakeHome, "alias-parent");
    await mkdir(validProfile, { recursive: true });
    await mkdir(braveProfile, { recursive: true });
    await symlink(validProfile, symToValid);
    await symlink(join(fakeHome, ".local", "share", "agent-chrome"), aliasParent);

    expect(isForbiddenBravePath("~/Library/Application Support/BraveSoftware/Brave-Origin")).toBe(true);
    expect(isForbiddenBravePath("/Applications/Brave Origin.app")).toBe(true);
    expect(isForbiddenBravePath(validProfile)).toBe(false);

    expect((await validateSafeChromeProfileDir(braveProfile, fakeHome)).ok).toBe(false);
    expect((await validateSafeChromeProfileDir(symToValid, fakeHome)).ok).toBe(false);
    expect((await validateSafeChromeProfileDir(join(aliasParent, "profile"), fakeHome)).ok).toBe(false);
    expect((await validateSafeChromeProfileDir(outside, fakeHome)).ok).toBe(false);

    const ok = await validateSafeChromeProfileDir(validProfile, fakeHome);
    expect(ok.ok).toBe(true);
  });

  test("reads loopback ws://127.0.0.1 DevToolsActivePort and rejects symlinks or bad ws paths", async () => {
    const dir = await makeTempDir("cg-port-");
    const portPath = join(dir, "DevToolsActivePort");
    await writeFile(portPath, "9222\n/devtools/browser/abc-123_XYZ\n", "utf8");
    const ok = await readLoopbackDevToolsPort(dir);
    expect(ok).toEqual({
      ok: true,
      port: 9222,
      wsUrl: "ws://127.0.0.1:9222/devtools/browser/abc-123_XYZ",
    });

    await writeFile(portPath, "9222\nhttp://evil.example/devtools\n", "utf8");
    expect((await readLoopbackDevToolsPort(dir)).ok).toBe(false);
  });
});

describe("CloudGeminiUsageCollector & UsageSource", () => {
  function makeConfig(overrides?: Partial<SmartRouterConfig["policy"]["cloudGemini"]>): SmartRouterConfig {
    return smartRouterSettingsSchema.parse({
      policy: {
        cloudGemini: {
          enabled: true,
          chromeProfileDir: "~/.local/share/agent-chrome/profile",
          refreshIntervalMinutes: 10,
          expiringWake: {
            enabled: true,
            expiringWindowHours: 36,
            minWeeklyRemainingPct: 30,
            maxSessionUsedPct: 75,
            cooldownMinutes: 240,
            targetAgentId: "bot-flow-1",
            targetServerId: "srv-local",
          },
          ...overrides,
        },
      },
    });
  }

  test("UsageSource returns [] when disabled and serves cached windows non-blockingly when enabled", async () => {
    const dir = await makeTempDir("cg-src-");
    let cfg = smartRouterSettingsSchema.parse({});
    const snap: CloudGeminiSnapshot = {
      version: 1,
      status: "available",
      observedAt: "2026-12-27T02:00:00.000Z",
      planLabel: "Ultra",
      fiveHourly: { usedPct: 25, remainingPct: 75, resetsAt: "2026-12-27T07:00:00.000Z" },
      weekly: { usedPct: 40, remainingPct: 60, resetsAt: "2026-12-28T10:00:00.000Z" },
      accountSlot: null,
      errorMessage: null,
    };

    const collector = new CloudGeminiUsageCollector({
      getConfig: () => cfg,
      probeCdp: async () => snap,
      snapshotPath: join(dir, "cloud-gemini-snapshot.json"),
      wakeStatePath: join(dir, "cloud-gemini-wake-state.json"),
      now: () => Date.parse("2026-12-27T02:00:00.000Z"),
    });
    const source = createCloudGeminiUsageSource({ collector });
    expect(source.id).toBe(CLOUD_GEMINI_USAGE_SOURCE_ID);

    // Disabled by default -> discover yields zero accounts.
    expect(await source.discover({ kind: "global" })).toEqual([]);

    // Enable and refresh -> persists 0600 snapshot and exposes weekly + 5h windows.
    cfg = makeConfig();
    await collector.refresh({ force: true });
    const st = await stat(join(dir, "cloud-gemini-snapshot.json"));
    expect(st.mode & 0o777).toBe(0o600);

    const accounts = await source.discover({ kind: "global" });
    expect(accounts).toHaveLength(1);
    const report = await source.fetch(accounts[0]!.input);
    expect(report.status).toBe("available");
    if (report.status === "available") {
      expect(report.windows.map((w) => w.id)).toEqual(["gemini-web-weekly", "gemini-web-5h"]);
      expect(report.windows[0]!.remainingPct).toBe(60);
      expect(report.windows[1]!.usedPct).toBe(25);
    }
    collector.dispose();
  });

  test("expiring wake requires 2 distinct raw readings >= 60s apart, resets on cycle/error, respects busy/brake/cooldown, and persists crash-safe dedupe", async () => {
    const dir = await makeTempDir("cg-wake-");
    const brakePath = join(dir, "brake.json");
    const wakeStatePath = join(dir, "wake-state.json");
    let nowMs = Date.parse("2026-12-27T02:00:00.000Z");
    const weeklyReset = new Date(nowMs + 20 * 3_600_000).toISOString();

    let botStatus: "idle" | "running" = "idle";
    let botBackgroundWork: { count: number; runningCount?: number } | undefined;
    let botWaitingOn = 0;
    const sent: Array<{ text: string; messageId?: string }> = [];

    const fakePaseo = {
      hosts: { list: async () => ({ self: { serverId: "srv-local" }, hosts: [] }) },
      agents: {
        ref: (id: string) => ({
          refresh: async () => ({
            agent: {
              id,
              title: "Flow",
              status: botStatus,
              archivedAt: null,
              waitingOn: botWaitingOn,
              localWaitingOn: botWaitingOn,
              ...(botBackgroundWork ? { backgroundWork: botBackgroundWork } : {}),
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
      policy: {
        cloudGemini: {
          enabled: true,
          chromeProfileDir: "~/.local/share/agent-chrome/profile",
          refreshIntervalMinutes: 10,
          expiringWake: {
            enabled: true,
            expiringWindowHours: 36,
            minWeeklyRemainingPct: 30,
            maxSessionUsedPct: 75,
            cooldownMinutes: 240,
            targetAgentId: "bot-flow-1",
            targetServerId: "srv-local",
          },
        },
      },
      recovery: {
        quotaRebound: {
          qualityBrakePath: brakePath,
        },
      },
    });

    const makeSnap = (
      obsMs: number,
      patch?: Partial<CloudGeminiSnapshot>,
    ): CloudGeminiSnapshot => ({
      version: 1,
      status: "available",
      observedAt: new Date(obsMs).toISOString(),
      planLabel: "Ultra",
      fiveHourly: { usedPct: 30, remainingPct: 70, resetsAt: new Date(obsMs + 3 * 3_600_000).toISOString() },
      weekly: { usedPct: 35, remainingPct: 65, resetsAt: weeklyReset },
      accountSlot: 0,
      errorMessage: null,
      ...patch,
    });

    const collector = new CloudGeminiUsageCollector({
      getConfig: () => cfg,
      getPaseo: () => fakePaseo,
      snapshotPath: join(dir, "snap.json"),
      wakeStatePath,
      now: () => nowMs,
    });

    // Reading 1 -> awaits second distinct reading.
    expect((await collector.evaluateExpiringWake(makeSnap(nowMs), cfg.policy.cloudGemini!)).reason).toBe(
      "awaiting_second_reading",
    );

    // Same observedAt -> rejected as duplicate.
    expect((await collector.evaluateExpiringWake(makeSnap(nowMs), cfg.policy.cloudGemini!)).reason).toBe(
      "duplicate_observation",
    );

    // Only 30s later -> gap too short.
    nowMs += 30_000;
    expect((await collector.evaluateExpiringWake(makeSnap(nowMs), cfg.policy.cloudGemini!)).reason).toBe(
      "confirmation_gap_too_short",
    );

    // Error reading resets confirmation chain.
    nowMs += 60_000;
    expect(
      (
        await collector.evaluateExpiringWake(
          makeSnap(nowMs, { status: "unauthenticated", weekly: null }),
          cfg.policy.cloudGemini!,
        )
      ).reason,
    ).toBe("quota_unavailable");

    // Missing 5h window fails closed instead of waking without short-window headroom.
    expect(
      (await collector.evaluateExpiringWake(makeSnap(nowMs, { fiveHourly: null }), cfg.policy.cloudGemini!))
        .reason,
    ).toBe("session_window_missing");

    // Re-start 2-reading confirmation; missing brake file fails closed just like paused: true.
    nowMs += 60_000;
    expect((await collector.evaluateExpiringWake(makeSnap(nowMs), cfg.policy.cloudGemini!)).reason).toBe(
      "awaiting_second_reading",
    );
    nowMs += 90_000;
    expect((await collector.evaluateExpiringWake(makeSnap(nowMs), cfg.policy.cloudGemini!)).reason).toBe(
      "quality_brake_tripped",
    );
    await writeFile(brakePath, JSON.stringify({ paused: true }), "utf8");
    await chmod(brakePath, 0o600);
    nowMs += 90_000;
    expect((await collector.evaluateExpiringWake(makeSnap(nowMs), cfg.policy.cloudGemini!)).reason).toBe(
      "quality_brake_tripped",
    );
    await writeFile(brakePath, JSON.stringify({ paused: false }), "utf8");
    await chmod(brakePath, 0o600);

    // Busy target -> suppressed.
    botStatus = "running";
    nowMs += 90_000;
    expect((await collector.evaluateExpiringWake(makeSnap(nowMs), cfg.policy.cloudGemini!)).reason).toBe(
      "target_busy",
    );
    // Idle target holding control-plane waits (waitingOn + backgroundWork.count) must STILL wake!
    botStatus = "idle";
    botWaitingOn = 1;
    botBackgroundWork = { count: 1 };

    // Idle target & open brake -> sends exactly once and persists confirmed delivery.
    nowMs += 90_000;
    const woke = await collector.evaluateExpiringWake(makeSnap(nowMs), cfg.policy.cloudGemini!);
    expect(woke).toEqual({ woken: true, reason: "sent" });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.messageId).toMatch(/^smart-router:cloud-gemini-wake:[0-9a-f]{16}$/);
    expect(sent[0]!.text).toContain("云端 Gemini 临期余量提醒");

    // Reloaded collector instance inside cooldown window must NOT double-wake.
    const persistedRaw = JSON.parse(await readFile(wakeStatePath, "utf8")) as {
      deliveries: Record<string, { status: string }>;
    };
    expect(Object.values(persistedRaw.deliveries)[0]?.status).toBe("confirmed");

    const reloaded = new CloudGeminiUsageCollector({
      getConfig: () => cfg,
      getPaseo: () => fakePaseo,
      snapshotPath: join(dir, "snap.json"),
      wakeStatePath,
      now: () => nowMs,
    });
    nowMs += 5 * 60_000;
    await reloaded.evaluateExpiringWake(makeSnap(nowMs), cfg.policy.cloudGemini!);
    nowMs += 90_000;
    const secondAttempt = await reloaded.evaluateExpiringWake(makeSnap(nowMs), cfg.policy.cloudGemini!);
    expect(secondAttempt).toEqual({ woken: false, reason: "cooldown_active" });
    expect(sent).toHaveLength(1);

    collector.dispose();
    reloaded.dispose();
  });

  async function cycleFixture(now: () => number) {
    const dir = await makeTempDir("cg-cycle-cap-");
    const wakeStatePath = join(dir, "wake-state.json");
    const week1ResetMs = Date.parse("2026-12-30T02:05:29.918Z");
    const sent: Array<{ text: string; messageId?: string }> = [];

    const fakePaseo = {
      hosts: { list: async () => ({ self: { serverId: "srv-local" }, hosts: [] }) },
      agents: {
        ref: (id: string) => ({
          refresh: async () => ({
            agent: { id, title: "Flow", status: "idle", archivedAt: null, labels: { "paseo-bots.bot": "flow" } },
          }),
          send: async (text: string, opts?: { messageId?: string }) => {
            sent.push({ text, messageId: opts?.messageId });
          },
        }),
      },
    } as never;

    const cfg = smartRouterSettingsSchema.parse({
      policy: {
        cloudGemini: {
          enabled: true,
          chromeProfileDir: "~/.example/mock-chrome-profile",
          refreshIntervalMinutes: 10,
          expiringWake: {
            enabled: true,
            expiringWindowHours: 36,
            minWeeklyRemainingPct: 30,
            maxSessionUsedPct: 75,
            cooldownMinutes: 240,
            targetAgentId: "bot-flow-1",
            targetServerId: "srv-local",
          },
        },
      },
    });
    const makeSnap = (obsMs: number, resetMs: number, weeklyUsedPct = 0.45): CloudGeminiSnapshot => ({
      version: 1,
      status: "available",
      observedAt: new Date(obsMs).toISOString(),
      planLabel: "Ultra",
      fiveHourly: { usedPct: 1, remainingPct: 99, resetsAt: new Date(obsMs + 3 * 3_600_000).toISOString() },
      weekly: {
        usedPct: weeklyUsedPct,
        remainingPct: Number((100 - weeklyUsedPct).toFixed(2)),
        resetsAt: new Date(resetMs).toISOString(),
      },
      accountSlot: null,
      errorMessage: null,
    });

    const open = () =>
      new CloudGeminiUsageCollector({
        getConfig: () => cfg,
        getPaseo: () => fakePaseo,
        snapshotPath: join(dir, "snap.json"),
        wakeStatePath,
        now,
      });
    return { dir, wakeStatePath, week1ResetMs, sent, fakePaseo, cfg, makeSnap, open };
  }

  test("counts one wake per account, target and week across slot changes and restarts", async () => {
    let nowMs = Date.parse("2026-12-29T00:00:00Z");
    const { open, week1ResetMs, cfg, sent, makeSnap } = await cycleFixture(() => nowMs);
    const policy = cfg.policy.cloudGemini!;
    const first = "ab1234567890cdef";
    const other = "cd1234567890efab";
    let collector = open();
    let reset = week1ResetMs;
    const sample = async (accountFingerprint: string | null, accountSlot: number | null) => {
      nowMs += 90_000;
      const snap = { ...makeSnap(nowMs, reset), accountFingerprint, accountSlot };
      return (await collector.evaluateExpiringWake(snap, policy)).reason;
    };
    expect(await sample(first, null)).toBe("awaiting_second_reading");
    expect(await sample(first, null)).toBe("sent");
    nowMs += 5 * 3_600_000;
    expect(await sample(first, 1)).toBe("cycle_wake_cap_reached");
    expect(await sample(first, 1)).toBe("cycle_wake_cap_reached");
    expect(sent).toHaveLength(1);

    collector.dispose();
    collector = open();
    policy.chromeProfileDir = "~/.example/other-profile";
    expect(await sample(first, 9)).toBe("awaiting_second_reading");
    expect(await sample(first, 9)).toBe("cycle_wake_cap_reached");
    expect(await sample(other, 9)).toBe("awaiting_second_reading");
    expect(await sample(other, 1)).toBe("sent");
    nowMs += 5 * 3_600_000;
    expect(await sample(null, 1)).toBe("awaiting_second_reading");
    expect(await sample(null, 2)).toBe("awaiting_second_reading");
    expect(await sample(null, 2)).toBe("cycle_identity_uncertain");
    expect(sent).toHaveLength(2);
    policy.expiringWake!.targetAgentId = "second-bot";
    expect(await sample(first, 1)).toBe("awaiting_second_reading");
    expect(await sample(first, 1)).toBe("sent");
    policy.expiringWake!.targetAgentId = "bot-flow-1";
    reset += 7 * 24 * 3_600_000;
    nowMs += 7 * 24 * 3_600_000;
    expect(await sample(first, 1)).toBe("awaiting_second_reading");
    expect(await sample(first, null)).toBe("sent");
    expect(new Set(sent.map((s) => s.messageId)).size).toBe(4);
    collector.dispose();
  });

  test.each([1, 2])("preserves slot-era v%i claims and progress without counting a migrated claim twice", async (version) => {
    let nowMs = Date.parse("2026-12-29T00:00:00Z");
    const { open, week1ResetMs, wakeStatePath, cfg, sent, makeSnap } = await cycleFixture(() => nowMs);
    const policy = cfg.policy.cloudGemini!;
    const wake = policy.expiringWake!;
    const accountFingerprint = "ab1234567890cdef";
    const base = { targetKey: "agent:bot-flow-1", weeklyResetBucket: Math.round(week1ResetMs / 60_000) };
    // Opaque keys from the old collector for this fixture's auto and explicit slot 9.
    await writeFile(wakeStatePath, JSON.stringify({
      version,
      deliveries: {
        first: {
          ...base, scopeKey: "23c5bffbe7cb1d98", status: "claimed", messageId: "old-1",
          claimedAtMs: nowMs - 10 * 3_600_000,
        },
        second: {
          ...base, scopeKey: "d103159657669fe5", status: "uncertain", messageId: "old-2",
          claimedAtMs: nowMs - 5 * 3_600_000, wakesInCycle: 2, baselineWeeklyUsedPct: 3,
        },
      },
    }));
    let collector = open();
    const sample = async (used: number) => {
      nowMs += 90_000;
      const snap = { ...makeSnap(nowMs, week1ResetMs, used), accountFingerprint, accountSlot: 1 };
      return (await collector.evaluateExpiringWake(snap, policy)).reason;
    };
    expect(await sample(3)).toBe("awaiting_second_reading");
    expect(await sample(3)).toBe("cycle_wake_cap_reached");
    collector.dispose();
    collector = open();
    policy.chromeProfileDir = "~/.example/other-profile";
    wake.maxWakesPerCycle = 5;
    expect(await sample(3)).toBe("awaiting_second_reading");
    expect(await sample(3)).toBe("no_progress_suppressed");
    expect(await sample(4)).toBe("sent");
    collector.dispose();
    collector = open();
    nowMs += 5 * 3_600_000;
    expect(await sample(5)).toBe("awaiting_second_reading");
    expect(await sample(5)).toBe("sent");
    nowMs += 5 * 3_600_000;
    expect(await sample(6)).toBe("cycle_wake_cap_reached");
    expect(sent).toHaveLength(2);
    expect(sent[0]!.text).toContain("4/5");
    expect(sent[1]!.text).toContain("5/5");
    const raw = await readFile(wakeStatePath, "utf8");
    expect(raw).not.toContain(accountFingerprint);
    expect(JSON.parse(raw).version).toBe(version);
    collector.dispose();
  });

  test("enforces per-cycle wake cap across 4h cooldown, resetsAt jitter, and legacy v1 state, then unlocks cleanly on the next weekly cycle", async () => {
    let nowMs = Date.parse("2026-12-29T10:00:00.000Z");
    const { dir, wakeStatePath, week1ResetMs, sent, fakePaseo, cfg, makeSnap, open } = await cycleFixture(() => nowMs);
    expect(cfg.policy.cloudGemini?.expiringWake?.maxWakesPerCycle).toBe(1);
    const collector = open();

    // Wake #1 in week 1 fires after 2 distinct readings.
    await collector.evaluateExpiringWake(makeSnap(nowMs, week1ResetMs), cfg.policy.cloudGemini!);
    nowMs += 90_000;
    expect(await collector.evaluateExpiringWake(makeSnap(nowMs, week1ResetMs), cfg.policy.cloudGemini!)).toEqual({
      woken: true,
      reason: "sent",
    });
    expect(sent).toHaveLength(1);

    // Strip new fields on disk to simulate upgrading from legacy v1 wake state before reload.
    const rawState = JSON.parse(await readFile(wakeStatePath, "utf8")) as {
      version: 1;
      deliveries: Record<string, Record<string, unknown>>;
      lastWakeAtMsByTarget: Record<string, number>;
    };
    for (const rec of Object.values(rawState.deliveries)) {
      delete rec.accountKey;
      delete rec.wakesInCycle;
      delete rec.weeklyResetMs;
      delete rec.baselineWeeklyUsedPct;
    }
    await writeFile(wakeStatePath, JSON.stringify(rawState, null, 2), "utf8");

    // Advance 5 hours (past 4h cooldown) AND swing resetsAt by -16m then +16m (32m span) -> MUST stay anchored to same cycle!
    const reloaded = open();
    nowMs += 5 * 3_600_000;
    const jitteredMinusMs = week1ResetMs - 16 * 60_000;
    const jitteredPlusMs = week1ResetMs + 16 * 60_000;
    await reloaded.evaluateExpiringWake(makeSnap(nowMs, jitteredMinusMs), cfg.policy.cloudGemini!);
    nowMs += 90_000;
    expect(await reloaded.evaluateExpiringWake(makeSnap(nowMs, jitteredPlusMs), cfg.policy.cloudGemini!)).toEqual({
      woken: false,
      reason: "cycle_wake_cap_reached",
    });
    expect(sent).toHaveLength(1);

    for (const identity of [{ accountSlot: 2 }, { accountFingerprint: "ab1234567890cdef" }]) {
      const check = () =>
        reloaded.evaluateExpiringWake({ ...makeSnap(nowMs, week1ResetMs), ...identity }, cfg.policy.cloudGemini!);
      nowMs += 90_000;
      expect((await check()).reason).toBe("awaiting_second_reading");
      nowMs += 90_000;
      expect((await check()).reason).toBe("cycle_identity_uncertain");
    }

    // Unreadable wake state fails closed without caching empty state, then recovers once readable.
    const corruptDir = await makeTempDir("cg-corrupt-");
    const corruptStatePath = join(corruptDir, "wake-state.json");
    await writeFile(corruptStatePath, "{bad-json", "utf8");
    const failClosedCollector = new CloudGeminiUsageCollector({
      getConfig: () => cfg,
      getPaseo: () => fakePaseo,
      snapshotPath: join(corruptDir, "snap.json"),
      wakeStatePath: corruptStatePath,
      now: () => nowMs,
    });
    await failClosedCollector.evaluateExpiringWake(makeSnap(nowMs, week1ResetMs), cfg.policy.cloudGemini!);
    nowMs += 90_000;
    expect(await failClosedCollector.evaluateExpiringWake(makeSnap(nowMs, week1ResetMs), cfg.policy.cloudGemini!)).toEqual({
      woken: false,
      reason: "wake_state_unreadable",
    });
    await rm(corruptStatePath);
    nowMs += 90_000;
    expect(await failClosedCollector.evaluateExpiringWake(makeSnap(nowMs, week1ResetMs), cfg.policy.cloudGemini!)).toEqual({
      woken: true,
      reason: "sent",
    });
    failClosedCollector.dispose();

    // Persist failure (read-only dir: read sees ENOENT cleanly, atomic write fails with EACCES) must NOT poison in-memory cycle cap once writable again.
    const readonlyDir = join(dir, "readonly-wake-dir");
    await mkdir(readonlyDir, { recursive: true });
    await chmod(readonlyDir, 0o500);
    const failPersistCollector = new CloudGeminiUsageCollector({
      getConfig: () => cfg,
      getPaseo: () => fakePaseo,
      snapshotPath: join(dir, "snap-p.json"),
      wakeStatePath: join(readonlyDir, "wake.json"),
      now: () => nowMs,
    });
    await failPersistCollector.evaluateExpiringWake(makeSnap(nowMs, week1ResetMs), cfg.policy.cloudGemini!);
    nowMs += 90_000;
    expect(await failPersistCollector.evaluateExpiringWake(makeSnap(nowMs, week1ResetMs), cfg.policy.cloudGemini!)).toEqual({
      woken: false,
      reason: "persist_aborted",
    });
    await chmod(readonlyDir, 0o700);
    nowMs += 90_000;
    expect(await failPersistCollector.evaluateExpiringWake(makeSnap(nowMs, week1ResetMs), cfg.policy.cloudGemini!)).toEqual({
      woken: true,
      reason: "sent",
    });
    failPersistCollector.dispose();

    // Paired positive: next weekly cycle (7 days later) unlocks cleanly without manual reset or restart.
    const sentBeforeWeek2 = sent.length;
    const week2ResetMs = week1ResetMs + 7 * 24 * 3_600_000;
    nowMs = week2ResetMs - 20 * 3_600_000;
    await reloaded.evaluateExpiringWake(makeSnap(nowMs, week2ResetMs), cfg.policy.cloudGemini!);
    nowMs += 90_000;
    expect(await reloaded.evaluateExpiringWake(makeSnap(nowMs, week2ResetMs), cfg.policy.cloudGemini!)).toEqual({
      woken: true,
      reason: "sent",
    });
    expect(sent).toHaveLength(sentBeforeWeek2 + 1);

    collector.dispose();
    reloaded.dispose();
  });

  test("suppresses follow-up wakes on zero quota progress when maxWakesPerCycle > 1 and allows them once measurable progress occurs", async () => {
    const dir = await makeTempDir("cg-no-progress-");
    const wakeStatePath = join(dir, "wake-state.json");
    let nowMs = Date.parse("2026-12-29T00:00:00.000Z");
    const weeklyResetMs = Date.parse("2026-12-30T02:05:29.918Z");
    const sent: Array<{ text: string; messageId?: string }> = [];

    const fakePaseo = {
      hosts: { list: async () => ({ self: { serverId: "srv-local" }, hosts: [] }) },
      agents: {
        ref: (id: string) => ({
          refresh: async () => ({
            agent: { id, title: "Flow", status: "idle", archivedAt: null, labels: { "paseo-bots.bot": "flow" } },
          }),
          send: async (text: string, opts?: { messageId?: string }) => {
            sent.push({ text, messageId: opts?.messageId });
          },
        }),
      },
    } as never;

    const cfg = smartRouterSettingsSchema.parse({
      policy: {
        cloudGemini: {
          enabled: true,
          chromeProfileDir: "~/.example/mock-chrome-profile",
          refreshIntervalMinutes: 10,
          expiringWake: {
            enabled: true,
            expiringWindowHours: 36,
            minWeeklyRemainingPct: 30,
            maxSessionUsedPct: 75,
            cooldownMinutes: 240,
            maxWakesPerCycle: 2,
            minProgressDeltaPp: 1,
            targetAgentId: "bot-flow-1",
            targetServerId: "srv-local",
          },
        },
      },
    });

    const makeSnap = (obsMs: number, weeklyUsedPct: number): CloudGeminiSnapshot => ({
      version: 1,
      status: "available",
      observedAt: new Date(obsMs).toISOString(),
      planLabel: "Ultra",
      fiveHourly: { usedPct: 5, remainingPct: 95, resetsAt: new Date(obsMs + 3 * 3_600_000).toISOString() },
      weekly: {
        usedPct: weeklyUsedPct,
        remainingPct: Number((100 - weeklyUsedPct).toFixed(2)),
        resetsAt: new Date(weeklyResetMs).toISOString(),
      },
      accountSlot: null,
      errorMessage: null,
    });

    const collector = new CloudGeminiUsageCollector({
      getConfig: () => cfg,
      getPaseo: () => fakePaseo,
      snapshotPath: join(dir, "snap.json"),
      wakeStatePath,
      now: () => nowMs,
    });

    // Wake #1 at 0.13% weekly used (also exercises exact IEEE-754 1.13 - 0.13 basis-point boundary).
    await collector.evaluateExpiringWake(makeSnap(nowMs, 0.13), cfg.policy.cloudGemini!);
    nowMs += 90_000;
    expect(await collector.evaluateExpiringWake(makeSnap(nowMs, 0.13), cfg.policy.cloudGemini!)).toEqual({
      woken: true,
      reason: "sent",
    });

    // 5h later: weekly used barely moved (0.13% -> 0.80%, delta 0.67pp < 1pp) -> suppressed!
    nowMs += 5 * 3_600_000;
    expect(await collector.evaluateExpiringWake(makeSnap(nowMs, 0.8), cfg.policy.cloudGemini!)).toEqual({
      woken: false,
      reason: "no_progress_suppressed",
    });
    expect(sent).toHaveLength(1);

    // Paired positive: weekly used hits exact +1.00pp boundary (0.13% -> 1.13%) -> wake #2 fires!
    nowMs += 10 * 60_000;
    expect(await collector.evaluateExpiringWake(makeSnap(nowMs, 1.13), cfg.policy.cloudGemini!)).toEqual({
      woken: true,
      reason: "sent",
    });
    expect(sent).toHaveLength(2);
    expect(sent[0]!.messageId).not.toBe(sent[1]!.messageId);

    // 5h later even with more progress -> blocked because maxWakesPerCycle (2) is reached!
    nowMs += 5 * 3_600_000;
    expect(await collector.evaluateExpiringWake(makeSnap(nowMs, 15.0), cfg.policy.cloudGemini!)).toEqual({
      woken: false,
      reason: "cycle_wake_cap_reached",
    });
    expect(sent).toHaveLength(2);

    collector.dispose();
  });

  test("backlog guard blocks saturated/unreadable/symlink dirs without locking the cycle and recovers immediately once drained", async () => {
    const fakeHome = await makeTempDir("cg-backlog-home-");
    const outside = await makeTempDir("cg-backlog-outside-");
    const backlogDir = join(fakeHome, ".local", "share", "queue", "pending");
    const symlinkBacklog = join(fakeHome, "backlog-link");
    await mkdir(backlogDir, { recursive: true });
    await symlink(backlogDir, symlinkBacklog);

    let nowMs = Date.parse("2026-12-29T00:00:00.000Z");
    const weeklyResetMs = Date.parse("2026-12-30T02:05:29.918Z");
    const sent: Array<{ text: string; messageId?: string }> = [];

    const fakePaseo = {
      hosts: { list: async () => ({ self: { serverId: "srv-local" }, hosts: [] }) },
      agents: {
        ref: (id: string) => ({
          refresh: async () => ({
            agent: { id, title: "Flow", status: "idle", archivedAt: null, labels: { "paseo-bots.bot": "flow" } },
          }),
          send: async (text: string, opts?: { messageId?: string }) => {
            sent.push({ text, messageId: opts?.messageId });
          },
        }),
      },
    } as never;

    let activeBacklogDir = symlinkBacklog;
    const getCfg = () =>
      smartRouterSettingsSchema.parse({
        policy: {
          cloudGemini: {
            enabled: true,
            chromeProfileDir: "~/.example/mock-chrome-profile",
            refreshIntervalMinutes: 10,
            expiringWake: {
              enabled: true,
              expiringWindowHours: 36,
              minWeeklyRemainingPct: 30,
              maxSessionUsedPct: 75,
              cooldownMinutes: 240,
              maxWakesPerCycle: 1,
              backlogDir: activeBacklogDir,
              maxPendingBacklog: 2,
              targetAgentId: "bot-flow-1",
              targetServerId: "srv-local",
            },
          },
        },
      });

    const makeSnap = (obsMs: number): CloudGeminiSnapshot => ({
      version: 1,
      status: "available",
      observedAt: new Date(obsMs).toISOString(),
      planLabel: "Ultra",
      fiveHourly: { usedPct: 2, remainingPct: 98, resetsAt: new Date(obsMs + 3 * 3_600_000).toISOString() },
      weekly: { usedPct: 0.45, remainingPct: 99.55, resetsAt: new Date(weeklyResetMs).toISOString() },
      accountSlot: null,
      errorMessage: null,
    });

    const collector = new CloudGeminiUsageCollector({
      getConfig: getCfg,
      getPaseo: () => fakePaseo,
      snapshotPath: join(fakeHome, "snap.json"),
      wakeStatePath: join(fakeHome, "wake.json"),
      homeOverride: fakeHome,
      now: () => nowMs,
    });

    // Establish 2-reading confirmation.
    await collector.evaluateExpiringWake(makeSnap(nowMs), getCfg().policy.cloudGemini!);
    nowMs += 90_000;

    // Symlink backlogDir -> fails closed.
    expect(await collector.evaluateExpiringWake(makeSnap(nowMs), getCfg().policy.cloudGemini!)).toEqual({
      woken: false,
      reason: "backlog_unreadable",
    });

    // Path escaping HOME -> fails closed.
    activeBacklogDir = outside;
    nowMs += 90_000;
    expect(await collector.evaluateExpiringWake(makeSnap(nowMs), getCfg().policy.cloudGemini!)).toEqual({
      woken: false,
      reason: "backlog_unreadable",
    });

    // Real dir with 3 JSON files (> maxPendingBacklog: 2) -> saturated, does NOT consume cycle cap.
    activeBacklogDir = backlogDir;
    await writeFile(join(backlogDir, "a.json"), "{}", "utf8");
    await writeFile(join(backlogDir, "b.json"), "{}", "utf8");
    await writeFile(join(backlogDir, "c.json"), "{}", "utf8");
    await writeFile(join(backlogDir, ".tmp.json"), "{}", "utf8");
    await writeFile(join(backlogDir, "readme.txt"), "ignore", "utf8");
    nowMs += 90_000;
    expect(await collector.evaluateExpiringWake(makeSnap(nowMs), getCfg().policy.cloudGemini!)).toEqual({
      woken: false,
      reason: "backlog_saturated",
    });
    expect(sent).toHaveLength(0);

    // Paired positive recovery (same session, zero restart): drain to 2 JSON files -> wakes cleanly!
    await rm(join(backlogDir, "c.json"));
    nowMs += 90_000;
    expect(await collector.evaluateExpiringWake(makeSnap(nowMs), getCfg().policy.cloudGemini!)).toEqual({
      woken: true,
      reason: "sent",
    });
    expect(sent).toHaveLength(1);

    collector.dispose();
  });

  test("ego browser backend probes Cloud Gemini via ego-browser without DevToolsActivePort", async () => {
    expect(isEgoBrowserProfileSpec("ego")).toBe(true);
    expect(isEgoBrowserProfileSpec("ego-browser")).toBe(true);
    expect(isEgoBrowserProfileSpec("ego-lite")).toBe(true);
    expect(isEgoBrowserProfileSpec("~/.local/share/agent-chrome/profile")).toBe(false);

    const sampleGraphql = `)]}'\n${JSON.stringify([
      {
        data: {
          viewer: {
            if_can_see_usage_limits: {
              rpcs: {
                getUsageInfo: {
                  subscriptionTier: "TIER2",
                  pools: [
                    { poolType: "GXU_FIVE_HOURLY", percentageUsed: 0.04, gxu: { windowRefreshesAt: "2026-12-30T11:00:00Z" } },
                    { poolType: "GXU_WEEKLY", percentageUsed: 0.015, gxu: { windowRefreshesAt: "2027-01-05T00:00:00Z" } },
                  ],
                },
              },
            },
          },
        },
      },
    ])}`;

    const okSnap = await probeCloudGeminiViaCdp({
      chromeProfileDir: "ego",
      homeOverride: "/tmp/fake-home",
      now: () => Date.parse("2026-12-30T06:00:00Z"),
      egoRunner: async ({ egoBin, script }) => {
        expect(egoBin).toBe("/tmp/fake-home/.local/bin/ego-browser");
        expect(script).toContain("createTaskSpace");
        expect(script).toContain("task.finish({ keep: [] })");
        const payload = {
          kind: "evaluated",
          evaluated: {
            origin: "https://gemini.google.com",
            href: "https://gemini.google.com/robots.txt",
            attempts: [{ slot: null, status: 200, redirected: false, url: "https://gemini.google.com/_/BardChatUi/graphql", bodyText: sampleGraphql }],
          },
        };
        return { code: 0, stdout: `__CLOUD_GEMINI_EGO__:${JSON.stringify(payload)}\n`, stderr: "" };
      },
    });
    expect(okSnap.status).toBe("available");
    expect(okSnap.fiveHourly?.usedPct).toBe(4);
    expect(okSnap.weekly?.usedPct).toBe(1.5);

    const unauthSnap = await probeCloudGeminiViaCdp({
      chromeProfileDir: "ego",
      homeOverride: "/tmp/fake-home",
      egoRunner: async () => ({ code: 0, stdout: `__CLOUD_GEMINI_EGO__:{"kind":"unauthenticated"}\n`, stderr: "" }),
    });
    expect(unauthSnap.status).toBe("unauthenticated");

    const notReadySnap = await probeCloudGeminiViaCdp({
      chromeProfileDir: "ego",
      homeOverride: "/tmp/fake-home",
      egoRunner: async () => ({ code: 1, stdout: "Please complete the onboarding process first.", stderr: "" }),
    });
    expect(notReadySnap.status).toBe("chrome_not_running");
  });

  test("E09: ego probe uses bounded inner timeouts, graceful SIGTERM cleanup, process-group SIGKILL escalation, and stale probe space sweep", async () => {
    const fakeHome = await makeTempDir("cg-e09-home-");
    const binDir = join(fakeHome, ".local", "bin");
    await mkdir(binDir, { recursive: true, mode: 0o700 });
    const modeFile = join(fakeHome, "mode.txt");
    const traceFile = join(fakeHome, "trace.log");
    const grandchildPidFile = join(fakeHome, "grandchild.pid");
    const fakeEgoBin = join(binDir, "ego-browser");

    const sampleGraphql = `)]}'\n${JSON.stringify([
      {
        data: {
          viewer: {
            if_can_see_usage_limits: {
              rpcs: {
                getUsageInfo: {
                  subscriptionTier: "TIER2",
                  pools: [
                    { poolType: "GXU_FIVE_HOURLY", percentageUsed: 0.12, gxu: { windowRefreshesAt: "2027-01-02T11:00:00Z" } },
                    { poolType: "GXU_WEEKLY", percentageUsed: 0.25, gxu: { windowRefreshesAt: "2027-01-08T00:00:00Z" } },
                  ],
                },
              },
            },
          },
        },
      },
    ])}`;

    const nowMs = Date.parse("2027-01-02T06:00:00.000Z");
    const agedSpaceName = `smart-router-gemini-probe-${(nowMs - 120_000).toString(36)}-a1b2c3d4`;
    const freshSpaceName = `smart-router-gemini-probe-${(nowMs - 5_000).toString(36)}-11223344`;

    // Real fake ego-browser executable exercising defaultRunEgoProbe process-group & SIGTERM/SIGKILL semantics.
    await writeFile(
      fakeEgoBin,
      `#!/usr/bin/env node
const fs = require("node:fs");
const { spawn } = require("node:child_process");
const mode = fs.readFileSync(${JSON.stringify(modeFile)}, "utf8").trim();
let script = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => { script += d; });
process.stdin.on("end", async () => {
  const append = (line) => fs.appendFileSync(${JSON.stringify(traceFile)}, line + "\\n");
  if (mode === "stubborn") {
    if (script.includes("useTaskSpace(targetName)")) {
      const m = /const targetName = ("[^"]+")/.exec(script);
      append("OUT_OF_BAND_CLEANUP:" + (m ? JSON.parse(m[1]) : "unknown"));
      return;
    }
    process.on("SIGTERM", () => append("PARENT_IGNORED_SIGTERM"));
    const gc = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);"], { stdio: "ignore" });
    fs.writeFileSync(${JSON.stringify(grandchildPidFile)}, String(gc.pid));
    append("STUBBORN_STARTED");
    setInterval(() => {}, 1000);
    return;
  }
  if (mode === "graceful") {
    const gc = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);"], { stdio: "ignore" });
    fs.writeFileSync(${JSON.stringify(grandchildPidFile)}, String(gc.pid));
    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
    const fn = new AsyncFunction("createTaskSpace", "listTaskSpaces", "useTaskSpace", script);
    await fn(
      async (name) => {
        append("TASK_SPACE_CREATED:" + name);
        return {
          page: () => ({
            goto: () => new Promise(() => {}),
            evaluate: () => new Promise(() => {}),
          }),
          finish: async () => {
            append("TASK_SPACE_FINISHED:" + name);
          },
        };
      },
      async () => [],
      async () => null,
    );
    // Keep alive after inner timeout only if testing external SIGTERM; normally inner deadline exits cleanly.
    return;
  }
  if (mode === "healthy") {
    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
    const fn = new AsyncFunction("createTaskSpace", "listTaskSpaces", "useTaskSpace", script);
    const spaces = [
      { id: "sp-legacy", name: "smart-router-gemini-probe-deadbeef", ownership: "agent" },
      { id: "sp-aged", name: ${JSON.stringify(agedSpaceName)}, ownership: "agent" },
      { id: "sp-fresh", name: ${JSON.stringify(freshSpaceName)}, ownership: "agent" },
      { id: "sp-user", name: "smart-router-gemini-probe-cafebabe", ownership: "user" },
      { id: "sp-other", name: "user-work-space", ownership: "agent" },
    ];
    await fn(
      async (name) => {
        append("CREATED:" + name);
        return {
          page: () => ({
            goto: async (_url, opts) => {
              append("GOTO_OPTS:" + JSON.stringify(opts || null));
            },
            evaluate: async (cb) => {
              globalThis.location = { origin: "https://gemini.google.com", href: "https://gemini.google.com/robots.txt" };
              globalThis.fetch = async (_url, init) => {
                append("FETCH_HAS_SIGNAL:" + String(Boolean(init && init.signal)));
                return {
                  status: 200,
                  redirected: false,
                  url: "https://gemini.google.com/_/BardChatUi/graphql",
                  text: async () => ${JSON.stringify(sampleGraphql)},
                };
              };
              return await cb();
            },
          }),
          finish: async (opts) => {
            append("FINISHED:" + name + ":" + JSON.stringify(opts));
          },
        };
      },
      async () => spaces,
      async (idOrName) => ({
        finish: async (opts) => {
          append("STALE_FINISHED:" + idOrName + ":" + JSON.stringify(opts));
        },
      }),
    );
  }
});
`,
      { mode: 0o755 },
    );

    const isPidAlive = (pid: number): boolean => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    const waitForPidExit = async (pid: number, budgetMs = 1_000): Promise<boolean> => {
      const deadline = Date.now() + budgetMs;
      while (Date.now() < deadline) {
        if (!isPidAlive(pid)) return true;
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      return !isPidAlive(pid);
    };

    const spawnedGrandchildren: number[] = [];
    try {
      // 1) Normal-path control through real defaultRunEgoProbe (also warms node before tight timeout checks):
      // verifies bounded goto/fetch timeouts, stale probe space sweep, and clean finish.
      await writeFile(modeFile, "healthy", "utf8");
      await writeFile(traceFile, "", "utf8");
      const healthySnap = await probeCloudGeminiViaEgo({
        homeOverride: fakeHome,
        now: () => nowMs,
      });
      expect(healthySnap.status).toBe("available");
      expect(healthySnap.fiveHourly?.usedPct).toBe(12);
      expect(healthySnap.weekly?.usedPct).toBe(25);
      const healthyTrace = await readFile(traceFile, "utf8");
      expect(healthyTrace).toContain('GOTO_OPTS:{"timeout":5000,"waitUntil":"domcontentloaded"}');
      expect(healthyTrace).toContain("FETCH_HAS_SIGNAL:true");
      expect(healthyTrace).toContain('STALE_FINISHED:sp-legacy:{"keep":[]}');
      expect(healthyTrace).toContain('STALE_FINISHED:sp-aged:{"keep":[]}');
      expect(healthyTrace).not.toContain("sp-fresh");
      expect(healthyTrace).not.toContain("sp-user");
      expect(healthyTrace).not.toContain("sp-other");
      expect(healthyTrace).toContain("FINISHED:smart-router-gemini-probe-");

      // 2) Failure-path repro (unified inner work deadline): hanging page.goto trips the inner
      // deadline BEFORE outer timeout and runs finally { task.finish({ keep: [] }) } cleanly.
      await writeFile(modeFile, "graceful", "utf8");
      await writeFile(traceFile, "", "utf8");
      const gracefulSnap = await probeCloudGeminiViaEgo({
        homeOverride: fakeHome,
        now: () => nowMs,
        egoTimeoutMs: 1_200,
        egoTermGraceMs: 600,
      });
      expect(gracefulSnap.status).toBe("error");
      expect(gracefulSnap.errorMessage).toContain("timed out");
      const gracefulTrace = await readFile(traceFile, "utf8");
      expect(gracefulTrace).toContain("TASK_SPACE_CREATED:smart-router-gemini-probe-");
      expect(gracefulTrace).toContain("TASK_SPACE_FINISHED:smart-router-gemini-probe-");
      const gracefulGcPid = Number((await readFile(grandchildPidFile, "utf8")).trim());
      spawnedGrandchildren.push(gracefulGcPid);
      if (Number.isInteger(gracefulGcPid) && gracefulGcPid > 0) {
        try {
          process.kill(gracefulGcPid, "SIGKILL");
        } catch {}
      }

      // 3) Failure-path repro (outer timeout + stubborn child ignoring SIGTERM): escalates to
      // process-group SIGKILL (reaping grandchild) AND runs bounded out-of-band useTaskSpace cleanup.
      await writeFile(modeFile, "stubborn", "utf8");
      await writeFile(traceFile, "", "utf8");
      const stubbornSnap = await probeCloudGeminiViaEgo({
        homeOverride: fakeHome,
        now: () => nowMs,
        egoTimeoutMs: 600,
        egoTermGraceMs: 300,
      });
      expect(stubbornSnap.status).toBe("error");
      expect(stubbornSnap.errorMessage).toContain("timed out");
      const stubbornTrace = await readFile(traceFile, "utf8");
      expect(stubbornTrace).toContain("PARENT_IGNORED_SIGTERM");
      expect(stubbornTrace).toContain("OUT_OF_BAND_CLEANUP:smart-router-gemini-probe-");
      const stubbornGcPid = Number((await readFile(grandchildPidFile, "utf8")).trim());
      spawnedGrandchildren.push(stubbornGcPid);
      expect(Number.isInteger(stubbornGcPid) && stubbornGcPid > 0).toBe(true);
      expect(await waitForPidExit(stubbornGcPid)).toBe(true);

      // 4) F5: Multi-account partial timeout (slot 0 returned 401, slot 1 timed out) must classify as
      // `error` (never false `unauthenticated` / Speed 2 auth_failed), whereas complete 401 scan is `unauthenticated`.
      const partialTimeoutSnap = await probeCloudGeminiViaEgo({
        homeOverride: fakeHome,
        now: () => nowMs,
        egoRunner: async () => ({
          code: 0,
          stdout: `__CLOUD_GEMINI_EGO__:${JSON.stringify({
            kind: "evaluated",
            evaluated: {
              origin: "https://gemini.google.com",
              href: "https://gemini.google.com/robots.txt",
              attempts: [{ slot: null, status: 401, redirected: false, url: "https://gemini.google.com/graphql", bodyText: "" }],
              error: "Gemini web quota fetch timed out.",
            },
          })}\n`,
          stderr: "",
        }),
      });
      expect(partialTimeoutSnap.status).toBe("error");
      expect(partialTimeoutSnap.errorMessage).toContain("timed out");

      const fullDeniedSnap = await probeCloudGeminiViaEgo({
        homeOverride: fakeHome,
        now: () => nowMs,
        egoRunner: async () => ({
          code: 0,
          stdout: `__CLOUD_GEMINI_EGO__:${JSON.stringify({
            kind: "evaluated",
            evaluated: {
              origin: "https://gemini.google.com",
              href: "https://gemini.google.com/robots.txt",
              attempts: [{ slot: null, status: 401, redirected: false, url: "https://gemini.google.com/graphql", bodyText: "" }],
            },
          })}\n`,
          stderr: "",
        }),
      });
      expect(fullDeniedSnap.status).toBe("unauthenticated");

      // 5) Inner page.goto timeout runs finally { task.finish({ keep: [] }) } without hitting outer timeout.
      let innerFinished = false;
      const gotoTimeoutSnap = await probeCloudGeminiViaEgo({
        homeOverride: fakeHome,
        now: () => nowMs,
        egoRunner: async ({ script }) => {
          const logs: string[] = [];
          const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
          const fn = new AsyncFunction("createTaskSpace", "listTaskSpaces", "useTaskSpace", "console", script);
          await fn(
            async () => ({
              page: () => ({
                goto: async (_url: string, opts?: { timeout?: number }) => {
                  expect(typeof opts?.timeout).toBe("number");
                  expect(opts!.timeout!).toBeLessThan(18_000);
                  throw new Error("Navigation timeout exceeded");
                },
                evaluate: async () => ({}),
              }),
              finish: async (opts: { keep: string[] }) => {
                expect(opts).toEqual({ keep: [] });
                innerFinished = true;
              },
            }),
            async () => [],
            async () => null,
            { log: (...args: unknown[]) => logs.push(args.join(" ")) },
          );
          return { code: 0, stdout: `${logs.join("\n")}\n`, stderr: "" };
        },
      });
      expect(gotoTimeoutSnap.status).toBe("error");
      expect(gotoTimeoutSnap.errorMessage).toContain("Navigation timeout");
      expect(innerFinished).toBe(true);
    } finally {
      for (const pid of spawnedGrandchildren) {
        if (Number.isInteger(pid) && pid > 0) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {}
        }
      }
    }
  });

  test("E10: classifies in-script ego-browser connect/onboarding errors as chrome_not_running while keeping page network/timeout errors as error", async () => {
    const nowMs = Date.parse("2027-01-02T09:00:00.000Z");
    const runGeneratedScript = async (handlers: {
      createTaskSpace: () => Promise<unknown>;
    }) =>
      probeCloudGeminiViaEgo({
        homeOverride: "/tmp/fake-home-e10",
        now: () => nowMs,
        egoRunner: async ({ script }) => {
          const logs: string[] = [];
          const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
          const fn = new AsyncFunction("createTaskSpace", "listTaskSpaces", "useTaskSpace", "console", script);
          await fn(
            handlers.createTaskSpace,
            async () => [],
            async () => null,
            { log: (...args: unknown[]) => logs.push(args.join(" ")) },
          );
          return { code: 0, stdout: `${logs.join("\n")}\n`, stderr: "" };
        },
      });

    for (const errMsg of [
      "connect ECONNREFUSED /tmp/ego-browser.sock",
      "Please complete the onboarding process first.",
      "ego lite is not running",
      "ego-browser is unavailable",
      "ENOENT: no such file or directory, connect '/tmp/ego.sock'",
    ]) {
      const snap = await runGeneratedScript({
        createTaskSpace: async () => {
          throw new Error(errMsg);
        },
      });
      expect(snap.status).toBe("chrome_not_running");
    }

    // Legacy mock/in-script error payload without explicit stage also classifies connect/onboarding as chrome_not_running.
    const legacyConnectSnap = await probeCloudGeminiViaEgo({
      homeOverride: "/tmp/fake-home-e10",
      now: () => nowMs,
      egoRunner: async () => ({
        code: 0,
        stdout: `__CLOUD_GEMINI_EGO__:${JSON.stringify({ kind: "error", message: "Failed to connect to ego-browser daemon" })}\n`,
        stderr: "",
      }),
    });
    expect(legacyConnectSnap.status).toBe("chrome_not_running");

    // Negative controls: Chromium remote network failures, timeouts mentioning connection, and evaluate DOM misses stay `error`.
    for (const gotoErr of [
      "page.goto: net::ERR_CONNECTION_REFUSED at https://gemini.google.com/robots.txt",
      "page.goto: connection timed out after 2000ms",
    ]) {
      const snap = await runGeneratedScript({
        createTaskSpace: async () => ({
          page: () => ({
            goto: async () => {
              throw new Error(gotoErr);
            },
            evaluate: async () => ({}),
          }),
          finish: async () => {},
        }),
      });
      expect(snap.status).toBe("error");
    }

    for (const evalErr of ["Target node not found", "page.evaluate: selector #connect not found"]) {
      const snap = await runGeneratedScript({
        createTaskSpace: async () => ({
          page: () => ({
            goto: async () => {},
            evaluate: async () => {
              throw new Error(evalErr);
            },
          }),
          finish: async () => {},
        }),
      });
      expect(snap.status).toBe("error");
    }

    const timeoutSnap = await runGeneratedScript({
      createTaskSpace: async () => {
        throw new Error("createTaskSpace timed out after 2000ms");
      },
    });
    expect(timeoutSnap.status).toBe("error");
  });
});
