import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_RUNTIME_ALERTS_POLICY,
  isolateRuntimeAlertsInRawSettings,
  isAntiRecursionSource,
  isTransientUpstreamError,
  type RuntimeAlertsPolicy,
} from "../shared/runtime-alerts";
import { RsiAlertEmitter } from "./rsi-alert-emitter";

const dirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "rsi-alert-emitter-"));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (dirs.length > 0) {
    const dir = dirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

function makeBotAgent(id: string, title = "OpsBot") {
  return {
    id,
    title,
    archivedAt: null,
    internal: false,
    labels: { "bot-identity.role": "resident" },
    metadata: { "bot-identity.id": `ask-inbox:${id}`, "bot-identity.role": "resident" },
  };
}

function makeFakePaseo(options: {
  selfServerId?: string;
  localBots?: Record<string, ReturnType<typeof makeBotAgent>>;
  remoteHosts?: Record<
    string,
    {
      bots: Record<string, ReturnType<typeof makeBotAgent>>;
      sendError?: Error;
      disposed?: boolean;
      sent: Array<{ agentId: string; prompt: string; opts: unknown }>;
    }
  >;
  localSendError?: Error;
}) {
  const sent: Array<{ agentId: string; prompt: string; opts: unknown }> = [];
  const makeClient = (
    bots: Record<string, ReturnType<typeof makeBotAgent>>,
    sendErr: Error | undefined,
    bucket: Array<{ agentId: string; prompt: string; opts: unknown }>,
    onDispose?: () => void,
  ) => ({
    hosts: {
      list: async () => ({
        self: { serverId: options.selfServerId ?? "srv-local", label: "Local" },
        hosts: [],
      }),
      client: async (serverId: string) => {
        const remote = options.remoteHosts?.[serverId];
        if (!remote) return null;
        return makeClient(remote.bots, remote.sendError, remote.sent, () => {
          remote.disposed = true;
        });
      },
    },
    agents: {
      list: async () => ({
        entries: Object.values(bots).map((agent) => ({ agent })),
        pageInfo: { hasMore: false, nextCursor: null },
      }),
      ref: (agentId: string) => ({
        refresh: async () => (bots[agentId] ? { agent: bots[agentId] } : null),
        send: async (prompt: string, opts: unknown) => {
          if (sendErr) throw sendErr;
          bucket.push({ agentId, prompt, opts });
          return { status: "queued" };
        },
      }),
    },
    dispose: async () => {
      onDispose?.();
    },
  });

  return {
    sent,
    paseo: makeClient(options.localBots ?? {}, options.localSendError, sent) as never,
  };
}

describe("runtime-alerts pure guards & isolated parsing", () => {
  test("isolated parser preserves parent settings when runtimeAlerts is malformed", () => {
    const raw = {
      routes: [{ id: "feature" }],
      runtimeAlerts: { enabled: "yes-please", consecutiveThreshold: 0 },
    };
    const { sanitized, alerts } = isolateRuntimeAlertsInRawSettings(raw);
    expect(alerts.invalid).toBe(true);
    expect(alerts.config.enabled).toBe(false);
    expect(alerts.issueCodes.length).toBeGreaterThan(0);
    expect((sanitized as Record<string, unknown>).routes).toEqual([{ id: "feature" }]);
    expect(((sanitized as Record<string, unknown>).runtimeAlerts as RuntimeAlertsPolicy).enabled).toBe(false);
  });

  test("anti-recursion blocks RSI labels, canary metadata, [RSI] titles, and self-target non-paid alerts", () => {
    expect(isAntiRecursionSource({ metadata: { "workflow.canary": true } })).toBe(true);
    expect(isAntiRecursionSource({ metadata: { autonomous_rsi: "true" } })).toBe(true);
    expect(isAntiRecursionSource({ labels: { "autonomous_rsi": "true" } })).toBe(true);
    expect(isAntiRecursionSource({ labels: { '"workflow.canary"': "true" } })).toBe(true);
    expect(isAntiRecursionSource({ title: "[RSI] Fix guard" })).toBe(true);
    expect(
      isAntiRecursionSource(
        { agentId: "bot-ops" },
        { targetAgentId: "bot-ops", eventClass: "control_plane_consecutive_failures" },
      ),
    ).toBe(true);
    expect(
      isAntiRecursionSource(
        { agentId: "bot-ops" },
        { targetAgentId: "bot-ops", eventClass: "unexpected_paid_api" },
      ),
    ).toBe(false);
    expect(isAntiRecursionSource({ agentId: "normal-task", title: "Build feature" })).toBe(false);
  });

  test("transient upstream classifier filters 503/429/network errors without masking real code errors", () => {
    expect(isTransientUpstreamError({ status: 503, message: "Service Unavailable" })).toBe(true);
    expect(isTransientUpstreamError({ statusCode: 429, message: "Too Many Requests" })).toBe(true);
    expect(isTransientUpstreamError({ code: "ECONNRESET", message: "socket hang up" })).toBe(true);
    expect(isTransientUpstreamError(new Error("HTTP 502 Bad Gateway"))).toBe(true);
    expect(isTransientUpstreamError(new Error("rate limit exceeded"))).toBe(true);
    expect(isTransientUpstreamError(new Error("Corrupt JSON schema in outbox"))).toBe(false);
    expect(isTransientUpstreamError(new Error("Target agent not found"))).toBe(false);
  });
});

describe("RsiAlertEmitter state machine, cooldowns, crash recovery, and remote disposal", () => {
  test("control-plane threshold requires distinct non-transient failures in window, resets on success, and applies exponential cooldown", async () => {
    const dir = await makeTempDir();
    let clockMs = Date.parse("2027-01-01T00:00:00.000Z");
    const fake = makeFakePaseo({ localBots: { "bot-ops": makeBotAgent("bot-ops") } });
    const cfg: RuntimeAlertsPolicy = {
      enabled: true,
      targetAgentId: "bot-ops",
      targetServerId: "",
      targetBotMatch: "",
      windowMinutes: 60,
      consecutiveThreshold: 2,
      perFingerprintCooldownMinutes: 60,
      globalMinIntervalMinutes: 15,
    };
    const emitter = new RsiAlertEmitter({
      pluginId: "paseo-ask-inbox",
      dataDir: dir,
      getConfig: () => cfg,
      getPaseo: () => fake.paseo,
      now: () => clockMs,
    });

    // Transient 503 does not count.
    const t503 = await emitter.recordControlPlaneFailure({
      code: "outbox_delivery_failed",
      attemptId: "att-503",
      error: { status: 503, message: "Service Unavailable" },
    });
    expect(t503.dispatched).toBe(false);
    expect(t503.reason).toBe("transient_upstream");

    // 1st real failure + duplicate callback for same attemptId stays below threshold.
    const f1 = await emitter.recordControlPlaneFailure({
      code: "outbox_delivery_failed",
      attemptId: "att-1",
      error: new Error("send rejected"),
    });
    expect(f1.reason).toBe("below_threshold");
    const f1Dup = await emitter.recordControlPlaneFailure({
      code: "outbox_delivery_failed",
      attemptId: "att-1",
      error: new Error("send rejected"),
    });
    expect(f1Dup.reason).toBe("below_threshold");

    // Success resets streak so next single failure stays below threshold.
    await emitter.recordControlPlaneSuccess("outbox_delivery_failed");
    const fAfterReset = await emitter.recordControlPlaneFailure({
      code: "outbox_delivery_failed",
      attemptId: "att-2",
      error: new Error("send rejected"),
    });
    expect(fAfterReset.reason).toBe("below_threshold");

    // 2nd distinct failure in 60m window triggers queued delivery.
    clockMs += 5 * 60_000;
    const f2 = await emitter.recordControlPlaneFailure({
      code: "outbox_delivery_failed",
      attemptId: "att-3",
      error: new Error("send rejected"),
    });
    expect(f2.dispatched).toBe(true);
    expect(f2.status).toBe("queued_at_daemon");
    expect(fake.sent.length).toBe(1);
    expect(fake.sent[0]!.prompt).toContain("[RUNTIME-RSI-ALERT]");
    expect(fake.sent[0]!.prompt).toContain("outbox_delivery_failed");
    expect((fake.sent[0]!.opts as { activeTurnBehavior?: string }).activeTurnBehavior).toBe("queue");

    // Paid-API alert is NEVER starved by the 15m global non-critical storm brake!
    clockMs += 60_000;
    const paid = await emitter.recordImmediate({
      eventClass: "unexpected_paid_api",
      code: "metered_fallback_selected",
      detailCode: "fallback_tier",
    });
    expect(paid.dispatched).toBe(true);
    expect(paid.status).toBe("queued_at_daemon");
    expect(fake.sent.length).toBe(2);

    // Non-critical hard invariant within 15m global spacing is suppressed by global storm brake.
    clockMs += 60_000;
    const stormSuppressed = await emitter.recordImmediate({
      eventClass: "hard_invariant_breach",
      code: "masked_schedule_tool_failure",
      dedupeKey: "run-1",
    });
    expect(stormSuppressed.dispatched).toBe(false);
    expect(stormSuppressed.reason).toBe("global_storm_cooldown");

    // Same fingerprint within 60m cooldown is suppressed; after 60m fires again with 120m backoff.
    clockMs += 30 * 60_000;
    await emitter.recordControlPlaneFailure({ code: "outbox_delivery_failed", attemptId: "att-4" });
    const suppressed = await emitter.recordControlPlaneFailure({
      code: "outbox_delivery_failed",
      attemptId: "att-5",
    });
    expect(suppressed.reason).toBe("fingerprint_cooldown");

    clockMs += 40 * 60_000; // > 60m since f2
    await emitter.recordControlPlaneFailure({ code: "outbox_delivery_failed", attemptId: "att-6" });
    const f3 = await emitter.recordControlPlaneFailure({
      code: "outbox_delivery_failed",
      attemptId: "att-7",
    });
    expect(f3.dispatched).toBe(true);
    expect(fake.sent.length).toBe(3);

    await emitter.dispose();
  });

  test("cross-host delivery disposes remote client, offline remote persists failed_remote, and startup promotes crashed claimed to uncertain", async () => {
    const dir = await makeTempDir();
    let clockMs = Date.parse("2027-01-01T01:00:00.000Z");
    const remoteBucket = {
      bots: { "bot-primary-ops": makeBotAgent("bot-primary-ops") },
      disposed: false,
      sent: [] as Array<{ agentId: string; prompt: string; opts: unknown }>,
    };
    const fake = makeFakePaseo({
      selfServerId: "srv-peer",
      remoteHosts: { "srv-primary": remoteBucket },
    });
    const cfg: RuntimeAlertsPolicy = {
      enabled: true,
      targetAgentId: "bot-primary-ops",
      targetServerId: "srv-primary",
      targetBotMatch: "",
      windowMinutes: 60,
      consecutiveThreshold: 2,
      perFingerprintCooldownMinutes: 60,
      globalMinIntervalMinutes: 15,
    };

    const emitter = new RsiAlertEmitter({
      pluginId: "paseo-smart-router",
      dataDir: dir,
      getConfig: () => cfg,
      getPaseo: () => fake.paseo,
      now: () => clockMs,
    });

    const ok = await emitter.recordImmediate({
      eventClass: "unexpected_paid_api",
      code: "credits_burn_breach",
      detailCode: "strict_session_burn",
    });
    expect(ok.dispatched).toBe(true);
    expect(ok.status).toBe("queued_at_daemon");
    expect(remoteBucket.sent.length).toBe(1);
    expect(remoteBucket.disposed).toBe(true);

    // Offline remote host persists failed_remote (zero cross-host guessing).
    const offlineCfg: RuntimeAlertsPolicy = { ...cfg, targetServerId: "srv-offline" };
    clockMs += 200 * 60_000;
    const offlineEmitter = new RsiAlertEmitter({
      pluginId: "paseo-smart-router",
      dataDir: dir,
      getConfig: () => offlineCfg,
      getPaseo: () => fake.paseo,
      now: () => clockMs,
    });
    const offline = await offlineEmitter.recordImmediate({
      eventClass: "hard_invariant_breach",
      code: "state_corruption",
      dedupeKey: "router-state.json",
    });
    expect(offline.dispatched).toBe(false);
    expect(offline.status).toBe("failed_remote");

    // Simulate interrupted mid-send crash (`status: "claimed"`) on disk -> startup recovery promotes to `uncertain`.
    const persisted = JSON.parse(await readFile(join(dir, "rsi-alerts-state.json"), "utf8"));
    persisted.records.push({
      ...persisted.records[0],
      eventId: "rtalert:paseo-smart-router:credits_burn_breach:crashed01",
      messageId: "runtime-alert:paseo-smart-router:crashed01",
      status: "claimed",
    });
    await writeFile(join(dir, "rsi-alerts-state.json"), JSON.stringify(persisted, null, 2));

    const restarted = new RsiAlertEmitter({
      pluginId: "paseo-smart-router",
      dataDir: dir,
      getConfig: () => cfg,
      getPaseo: () => fake.paseo,
      now: () => clockMs + 1000,
    });
    expect(await restarted.recoverPendingClaims()).toBe(1);
    const afterRecovery = JSON.parse(await readFile(join(dir, "rsi-alerts-state.json"), "utf8"));
    const crashed = afterRecovery.records.find(
      (r: { eventId: string }) => r.eventId === "rtalert:paseo-smart-router:credits_burn_breach:crashed01",
    );
    expect(crashed.status).toBe("uncertain");
    expect(crashed.deliveryReason).toBe("interrupted_before_ack");

    await emitter.dispose();
    await offlineEmitter.dispose();
    await restarted.dispose();
  });

  test("invalid target agent refuses delivery with config_target_invalid without guessing", async () => {
    const dir = await makeTempDir();
    const fake = makeFakePaseo({ localBots: { "other-bot": makeBotAgent("other-bot") } });
    const cfg: RuntimeAlertsPolicy = {
      enabled: true,
      targetAgentId: "missing-bot-id",
      targetServerId: "",
      targetBotMatch: "",
      windowMinutes: 60,
      consecutiveThreshold: 2,
      perFingerprintCooldownMinutes: 60,
      globalMinIntervalMinutes: 15,
    };
    const emitter = new RsiAlertEmitter({
      pluginId: "paseo-ask-inbox",
      dataDir: dir,
      getConfig: () => cfg,
      getPaseo: () => fake.paseo,
      now: () => Date.parse("2027-01-01T02:00:00.000Z"),
    });

    const res = await emitter.recordImmediate({
      eventClass: "hard_invariant_breach",
      code: "state_corruption",
      dedupeKey: "bots.json",
    });
    expect(res.dispatched).toBe(false);
    expect(res.status).toBe("config_target_invalid");
    expect(fake.sent.length).toBe(0);
    await emitter.dispose();
  });

  test("concurrent billing alert is never dropped during an in-flight send, unacked records are never count-evicted, and page.cursor pagination reaches page 2", async () => {
    const dir = await makeTempDir();
    let clockMs = Date.parse("2027-01-01T03:00:00.000Z");
    let releaseFirstSend: (() => void) | null = null;
    const sent: Array<{ agentId: string; prompt: string }> = [];
    const seenPageArgs: Array<unknown> = [];

    const botPage1 = makeBotAgent("bot-unrelated", "OtherBot");
    const botPage2 = makeBotAgent("bot-ops-page2", "TargetOps");
    let sendCalls = 0;

    const fakePaseo = {
      hosts: {
        list: async () => ({ self: { serverId: "srv-local", label: "Local" }, hosts: [] }),
        client: async () => null,
      },
      agents: {
        list: async (opts?: { page?: { limit?: number; cursor?: string } }) => {
          seenPageArgs.push(opts?.page);
          if (!opts?.page?.cursor) {
            return {
              entries: [{ agent: botPage1 }],
              pageInfo: { hasMore: true, nextCursor: "cursor-page-2" },
            };
          }
          return {
            entries: [{ agent: botPage2 }],
            pageInfo: { hasMore: false, nextCursor: null },
          };
        },
        ref: (agentId: string) => ({
          refresh: async () => (agentId === botPage2.id ? { agent: botPage2 } : null),
          send: async (prompt: string) => {
            sendCalls += 1;
            if (sendCalls === 1) {
              await new Promise<void>((resolve) => {
                releaseFirstSend = resolve;
              });
            }
            sent.push({ agentId, prompt });
            return { status: "queued" };
          },
        }),
      },
    } as never;

    const cfg: RuntimeAlertsPolicy = {
      enabled: true,
      targetAgentId: "",
      targetServerId: "",
      targetBotMatch: "TargetOps",
      windowMinutes: 60,
      consecutiveThreshold: 2,
      perFingerprintCooldownMinutes: 60,
      globalMinIntervalMinutes: 15,
    };

    const emitter = new RsiAlertEmitter({
      pluginId: "paseo-smart-router",
      dataDir: dir,
      getConfig: () => cfg,
      getPaseo: () => fakePaseo,
      now: () => clockMs,
    });

    const p1 = emitter.recordImmediate({
      eventClass: "hard_invariant_breach",
      code: "state_corruption",
      dedupeKey: "corrupt-1",
    });
    // Yield microtasks until first send suspends, then fire concurrent billing alert.
    await Promise.resolve();
    await Promise.resolve();
    const p2 = emitter.recordImmediate({
      eventClass: "unexpected_paid_api",
      code: "metered_fallback_selected",
      dedupeKey: "billing-1",
    });
    const res2 = await p2;
    expect(res2.dispatched).toBe(true);
    expect(res2.status).toBe("queued_at_daemon");
    releaseFirstSend?.();
    const res1 = await p1;
    expect(res1.dispatched).toBe(true);
    expect(sent.length).toBe(2);
    expect(sent.every((s) => s.agentId === botPage2.id)).toBe(true);
    expect(seenPageArgs.some((p) => (p as { cursor?: string } | undefined)?.cursor === "cursor-page-2")).toBe(true);

    // Unacknowledged records (>100) must NEVER be silently evicted by a static count cap.
    const offlineFake = makeFakePaseo({
      selfServerId: "srv-peer",
      remoteHosts: {},
    });
    const offlineCfg: RuntimeAlertsPolicy = {
      ...cfg,
      targetAgentId: "bot-ops-page2",
      targetServerId: "srv-offline",
      perFingerprintCooldownMinutes: 10,
      globalMinIntervalMinutes: 1,
    };
    const bulkEmitter = new RsiAlertEmitter({
      pluginId: "paseo-smart-router",
      dataDir: await makeTempDir(),
      getConfig: () => offlineCfg,
      getPaseo: () => offlineFake.paseo,
      now: () => clockMs,
    });
    for (let i = 0; i < 105; i += 1) {
      clockMs += 1_000;
      await bulkEmitter.recordImmediate({
        eventClass: "unexpected_paid_api",
        code: "credits_burn_breach",
        domainKey: `slot-${i}`,
        dedupeKey: `ev-${i}`,
      });
    }
    const bulkPersisted = JSON.parse(await readFile(bulkEmitter.statePath, "utf8")) as {
      records: Array<{ status: string }>;
    };
    expect(bulkPersisted.records.length).toBe(105);
    expect(bulkPersisted.records.every((r) => r.status === "failed_remote")).toBe(true);

    await emitter.dispose();
    await bulkEmitter.dispose();
  });

  test("observes process RSS with spacing, hysteresis reset, and reload isolation", async () => {
    const dir = await makeTempDir();
    let clockMs = Date.parse("2027-01-01T10:00:00.000Z");
    const targetBot = makeBotAgent("bot-mem", "Flow");
    const fake = makeFakePaseo({
      selfServerId: "srv-m6",
      localBots: { "bot-mem": targetBot },
    });
    const cfg: RuntimeAlertsPolicy = {
      ...DEFAULT_RUNTIME_ALERTS_POLICY,
      enabled: true,
      targetAgentId: "bot-mem",
      consecutiveThreshold: 2,
      windowMinutes: 60,
      perFingerprintCooldownMinutes: 60,
      globalMinIntervalMinutes: 1,
    };

    const emitter1 = new RsiAlertEmitter({
      pluginId: "paseo-ask-inbox",
      dataDir: dir,
      getConfig: () => cfg,
      getPaseo: () => fake.paseo,
      now: () => clockMs,
    });

    // Normal RSS -> null (zero alerts)
    expect(await emitter1.observeProcessMemory(300 * 1024 * 1024)).toBeNull();

    // First high-RSS sample -> below threshold
    const s1 = await emitter1.observeProcessMemory(1100 * 1024 * 1024);
    expect(s1?.dispatched).toBe(false);
    expect(s1?.reason).toBe("below_threshold");

    // Rapid second sample within 5 min -> spaced (never double-counted!)
    clockMs += 60_000;
    const spaced = await emitter1.observeProcessMemory(1120 * 1024 * 1024);
    expect(spaced?.dispatched).toBe(false);
    expect(spaced?.reason).toBe("sample_spaced");

    // Simulate plugin reload (fresh instance on same dataDir) -> MUST NOT inherit emitter1's streak!
    await emitter1.dispose();
    const emitter2 = new RsiAlertEmitter({
      pluginId: "paseo-ask-inbox",
      dataDir: dir,
      getConfig: () => cfg,
      getPaseo: () => fake.paseo,
      now: () => clockMs,
    });
    clockMs += 6 * 60_000;
    const afterReload1 = await emitter2.observeProcessMemory(1150 * 1024 * 1024);
    expect(afterReload1?.dispatched).toBe(false);
    expect(afterReload1?.reason).toBe("below_threshold");

    // Drop below 896 MiB -> resets streak cleanly!
    clockMs += 6 * 60_000;
    const rec = await emitter2.observeProcessMemory(700 * 1024 * 1024);
    expect(rec?.reason).toBe("memory_recovered");

    // Now two spaced high-RSS samples on the same live instance -> dispatches plugin_memory_drift!
    clockMs += 6 * 60_000;
    expect((await emitter2.observeProcessMemory(1180 * 1024 * 1024))?.reason).toBe("below_threshold");
    clockMs += 6 * 60_000;
    const fired = await emitter2.observeProcessMemory(1220 * 1024 * 1024);
    expect(fired?.dispatched).toBe(true);
    expect(fake.sent.length).toBe(1);
    expect(fake.sent[0]?.prompt).toContain('"code":"plugin_memory_drift"');

    await emitter2.dispose();
  });
});
