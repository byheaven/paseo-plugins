import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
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

function makeBotAgent(id: string, title = "Flow") {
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
        { agentId: "bot-flow" },
        { targetAgentId: "bot-flow", eventClass: "control_plane_consecutive_failures" },
      ),
    ).toBe(true);
    expect(
      isAntiRecursionSource(
        { agentId: "bot-flow" },
        { targetAgentId: "bot-flow", eventClass: "unexpected_paid_api" },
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
    const fake = makeFakePaseo({ localBots: { "bot-flow": makeBotAgent("bot-flow") } });
    const cfg: RuntimeAlertsPolicy = {
      enabled: true,
      targetAgentId: "bot-flow",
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
      bots: { "bot-m4-flow": makeBotAgent("bot-m4-flow") },
      disposed: false,
      sent: [] as Array<{ agentId: string; prompt: string; opts: unknown }>,
    };
    const fake = makeFakePaseo({
      selfServerId: "srv-m6",
      remoteHosts: { "srv-m4": remoteBucket },
    });
    const cfg: RuntimeAlertsPolicy = {
      enabled: true,
      targetAgentId: "bot-m4-flow",
      targetServerId: "srv-m4",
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
});
