import { afterEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { smartRouterSettingsSchema, type SmartRouterConfig } from "../shared/settings";
import {
  CLOUD_GEMINI_USAGE_SOURCE_ID,
  CloudGeminiUsageCollector,
  isForbiddenBravePath,
  parseCloudGeminiGraphqlResponse,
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
    botStatus = "idle";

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
});
