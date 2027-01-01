// Shared by paseo-ask-inbox and paseo-smart-router: edit common/server/rsi-alert-emitter.ts,
// then run `node scripts/sync-common.mjs`.
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { botDisplayName, isHiddenHelperAgent, isLiveBotChat, residentBot } from "../shared/bot-identity";
import {
  formatRuntimeAlertPrompt,
  isAntiRecursionSource,
  isTransientUpstreamError,
  RUNTIME_ALERT_CLASSES,
  RUNTIME_ALERT_CODES,
  RUNTIME_ALERT_STATES,
  sanitizeAlertToken,
  type AlertOriginContext,
  type RuntimeAlertClass,
  type RuntimeAlertCode,
  type RuntimeAlertsPolicy,
  type RuntimeAlertState,
} from "../shared/runtime-alerts";

type Paseo = PluginHandlerContext["paseo"];
type AgentEntry = Awaited<ReturnType<Paseo["agents"]["list"]>>["entries"][number];

const TERMINAL_RECORD_RETENTION_MS = 30 * 86_400_000;
const MAX_BACKOFF_MINUTES = 360;
const MAX_TARGET_PAGES = 10;
export const PLUGIN_MEMORY_HIGH_WATER_BYTES = 1024 * 1024 * 1024;
export const PLUGIN_MEMORY_RESET_WATER_BYTES = 896 * 1024 * 1024;
export const PLUGIN_MEMORY_MIN_SAMPLE_SPACING_MS = 5 * 60_000;

const ALERT_CLASS_SET = new Set<string>(RUNTIME_ALERT_CLASSES);
const ALERT_CODE_SET = new Set<string>(RUNTIME_ALERT_CODES);
const ALERT_STATE_SET = new Set<string>(RUNTIME_ALERT_STATES);

interface StreakEntry {
  attempts: Array<{ attemptId: string; atMs: number }>;
}

interface CooldownEntry {
  untilMs: number;
  level: number;
  lastEventId: string;
}

export interface RuntimeAlertRecord {
  eventId: string;
  messageId: string;
  payloadHash: string;
  fingerprint: string;
  eventClass: RuntimeAlertClass;
  code: RuntimeAlertCode;
  detailCode: string;
  pluginId: string;
  sourceHostId: string;
  countInWindow: number;
  windowMinutes: number;
  firstSeenAt: string;
  lastSeenAt: string;
  status: RuntimeAlertState;
  deliveryReason?: string;
  cooldownUntil: string;
  updatedAt: string;
}

interface PersistedState {
  version: 1;
  pluginId: string;
  configInvalid: boolean;
  updatedAt: string;
  lastNonCriticalWakeAtMs: number | null;
  streaks: Record<string, StreakEntry>;
  cooldowns: Record<string, CooldownEntry>;
  dedupeKeys: string[];
  records: RuntimeAlertRecord[];
}

export interface RsiAlertEmitOutcome {
  readonly dispatched: boolean;
  readonly status?: RuntimeAlertState;
  readonly reason: string;
  readonly eventId?: string;
}

export interface ImmediateAlertInput {
  readonly eventClass: "unexpected_paid_api" | "hard_invariant_breach";
  readonly code: RuntimeAlertCode;
  readonly detailCode?: string;
  readonly dedupeKey?: string;
  readonly domainKey?: string;
  readonly origin?: AlertOriginContext | null;
}

export interface ControlPlaneFailureInput {
  readonly code: RuntimeAlertCode;
  readonly attemptId: string;
  readonly domainKey?: string;
  readonly detailCode?: string;
  readonly error?: unknown;
  readonly thresholdOverride?: number;
  readonly instanceScopedStreak?: boolean;
  readonly origin?: AlertOriginContext | null;
}

export interface RsiAlertEmitterOptions {
  readonly pluginId: string;
  readonly dataDir: string;
  readonly getConfig: () => RuntimeAlertsPolicy;
  readonly isConfigInvalid?: () => boolean;
  readonly getPaseo: () => Paseo | null;
  readonly getSelfServerId?: () => Promise<string | null>;
  readonly now?: () => number;
}

const WRITE_CHAINS = new Map<string, Promise<unknown>>();

function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function emptyState(pluginId: string, nowIso: string): PersistedState {
  return {
    version: 1,
    pluginId,
    configInvalid: false,
    updatedAt: nowIso,
    lastNonCriticalWakeAtMs: null,
    streaks: {},
    cooldowns: {},
    dedupeKeys: [],
    records: [],
  };
}

function parseAlertRecord(raw: unknown): RuntimeAlertRecord | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (
    typeof r.eventId !== "string" ||
    typeof r.messageId !== "string" ||
    typeof r.payloadHash !== "string" ||
    typeof r.fingerprint !== "string" ||
    typeof r.eventClass !== "string" ||
    !ALERT_CLASS_SET.has(r.eventClass) ||
    typeof r.code !== "string" ||
    !ALERT_CODE_SET.has(r.code) ||
    typeof r.detailCode !== "string" ||
    typeof r.pluginId !== "string" ||
    typeof r.sourceHostId !== "string" ||
    typeof r.countInWindow !== "number" ||
    !Number.isInteger(r.countInWindow) ||
    r.countInWindow < 1 ||
    typeof r.windowMinutes !== "number" ||
    !Number.isInteger(r.windowMinutes) ||
    r.windowMinutes < 1 ||
    typeof r.firstSeenAt !== "string" ||
    typeof r.lastSeenAt !== "string" ||
    typeof r.status !== "string" ||
    !ALERT_STATE_SET.has(r.status) ||
    typeof r.cooldownUntil !== "string" ||
    typeof r.updatedAt !== "string"
  ) {
    return null;
  }
  return {
    eventId: r.eventId,
    messageId: r.messageId,
    payloadHash: r.payloadHash,
    fingerprint: r.fingerprint,
    eventClass: r.eventClass as RuntimeAlertClass,
    code: r.code as RuntimeAlertCode,
    detailCode: r.detailCode,
    pluginId: r.pluginId,
    sourceHostId: r.sourceHostId,
    countInWindow: r.countInWindow,
    windowMinutes: r.windowMinutes,
    firstSeenAt: r.firstSeenAt,
    lastSeenAt: r.lastSeenAt,
    status: r.status as RuntimeAlertState,
    ...(typeof r.deliveryReason === "string" ? { deliveryReason: r.deliveryReason } : {}),
    cooldownUntil: r.cooldownUntil,
    updatedAt: r.updatedAt,
  };
}

function parsePersistedState(raw: unknown): PersistedState | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (obj.version !== 1 || typeof obj.pluginId !== "string" || typeof obj.updatedAt !== "string") {
    return null;
  }
  const streaks: Record<string, StreakEntry> = {};
  if (obj.streaks && typeof obj.streaks === "object" && !Array.isArray(obj.streaks)) {
    for (const [k, v] of Object.entries(obj.streaks as Record<string, unknown>)) {
      if (!v || typeof v !== "object" || !Array.isArray((v as { attempts?: unknown }).attempts)) {
        return null;
      }
      const attempts: Array<{ attemptId: string; atMs: number }> = [];
      for (const item of (v as { attempts: unknown[] }).attempts) {
        if (
          !item ||
          typeof item !== "object" ||
          typeof (item as { attemptId?: unknown }).attemptId !== "string" ||
          typeof (item as { atMs?: unknown }).atMs !== "number"
        ) {
          return null;
        }
        attempts.push({
          attemptId: (item as { attemptId: string }).attemptId,
          atMs: (item as { atMs: number }).atMs,
        });
      }
      streaks[k] = { attempts };
    }
  }
  const cooldowns: Record<string, CooldownEntry> = {};
  if (obj.cooldowns && typeof obj.cooldowns === "object" && !Array.isArray(obj.cooldowns)) {
    for (const [k, v] of Object.entries(obj.cooldowns as Record<string, unknown>)) {
      if (!v || typeof v !== "object") return null;
      const cd = v as Record<string, unknown>;
      if (
        typeof cd.untilMs !== "number" ||
        typeof cd.level !== "number" ||
        !Number.isInteger(cd.level) ||
        cd.level < 0 ||
        cd.level > 6 ||
        typeof cd.lastEventId !== "string"
      ) {
        return null;
      }
      cooldowns[k] = { untilMs: cd.untilMs, level: cd.level, lastEventId: cd.lastEventId };
    }
  }
  if (obj.dedupeKeys !== undefined && !Array.isArray(obj.dedupeKeys)) return null;
  const dedupeKeys = ((obj.dedupeKeys as unknown[] | undefined) ?? []).filter(
    (k): k is string => typeof k === "string",
  );
  if (obj.records !== undefined && !Array.isArray(obj.records)) return null;
  const records: RuntimeAlertRecord[] = [];
  for (const item of (obj.records as unknown[] | undefined) ?? []) {
    const parsed = parseAlertRecord(item);
    if (!parsed) return null;
    records.push(parsed);
  }
  return {
    version: 1,
    pluginId: obj.pluginId,
    configInvalid: obj.configInvalid === true,
    updatedAt: obj.updatedAt,
    lastNonCriticalWakeAtMs:
      typeof obj.lastNonCriticalWakeAtMs === "number" ? obj.lastNonCriticalWakeAtMs : null,
    streaks,
    cooldowns,
    dedupeKeys,
    records,
  };
}

function isLiveResidentBotAgent(agent: AgentEntry["agent"] | null | undefined): boolean {
  if (!agent || agent.archivedAt) return false;
  if (isHiddenHelperAgent(agent)) return false;
  return Boolean(residentBot(agent)) && isLiveBotChat(agent);
}

/**
 * Zero-polling, crash-safe event-driven runtime alert emitter for Paseo plugins.
 * Persists claims atomically before calling `.send()` and promotes interrupted claims on startup.
 */
export class RsiAlertEmitter {
  private readonly pluginId: string;
  private readonly filePath: string;
  private readonly getConfig: () => RuntimeAlertsPolicy;
  private readonly isConfigInvalid: () => boolean;
  private readonly getPaseo: () => Paseo | null;
  private readonly getSelfServerId?: () => Promise<string | null>;
  private readonly now: () => number;
  private state: PersistedState | null = null;
  private loaded = false;
  private disposed = false;
  private readonly memoryInstanceKey: string;
  private readonly instanceStreaks = new Map<string, StreakEntry>();
  private lastHighMemorySampleAtMs = 0;
  private hadHighMemorySample = false;

  constructor(options: RsiAlertEmitterOptions) {
    this.pluginId = options.pluginId;
    this.filePath = resolve(join(options.dataDir, "rsi-alerts-state.json"));
    this.getConfig = options.getConfig;
    this.isConfigInvalid = options.isConfigInvalid ?? (() => false);
    this.getPaseo = options.getPaseo;
    this.getSelfServerId = options.getSelfServerId;
    this.now = options.now ?? (() => Date.now());
    this.memoryInstanceKey = `inst_${sha256Hex(`${this.pluginId}:${process.pid}:${randomUUID()}`).slice(0, 10)}`;
  }

  get statePath(): string {
    return this.filePath;
  }

  private runSerialized<T>(fn: () => Promise<T>): Promise<T> {
    const previous = WRITE_CHAINS.get(this.filePath) ?? Promise.resolve();
    const next = previous.then(fn, fn);
    const settled = next.then(
      () => undefined,
      () => undefined,
    );
    WRITE_CHAINS.set(this.filePath, settled);
    void settled.finally(() => {
      if (WRITE_CHAINS.get(this.filePath) === settled) {
        WRITE_CHAINS.delete(this.filePath);
      }
    });
    return next;
  }

  private async ensureLoaded(): Promise<PersistedState> {
    if (this.loaded && this.state) return this.state;
    const nowIso = new Date(this.now()).toISOString();
    try {
      const raw = await readFile(this.filePath, "utf8");
      const parsed = parsePersistedState(JSON.parse(raw));
      if (parsed) {
        this.state = parsed;
        this.loaded = true;
        return this.state;
      }
      await rename(this.filePath, `${this.filePath}.corrupt-${this.now()}`).catch(() => {});
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
        await rename(this.filePath, `${this.filePath}.corrupt-${this.now()}`).catch(() => {});
      }
    }
    this.state = emptyState(this.pluginId, nowIso);
    this.loaded = true;
    return this.state;
  }

  private async persist(state: PersistedState): Promise<void> {
    const nowMs = this.now();
    state.updatedAt = new Date(nowMs).toISOString();
    state.configInvalid = this.isConfigInvalid();
    // Retain every unacknowledged/unresolved alert record indefinitely until consumed;
    // prune only aged terminal `queued_at_daemon` records past the 30-day retention horizon.
    state.records = state.records.filter((rec) => {
      if (rec.status !== "queued_at_daemon") return true;
      const ts = Date.parse(rec.lastSeenAt || rec.updatedAt || "");
      return !Number.isFinite(ts) || nowMs - ts <= TERMINAL_RECORD_RETENTION_MS;
    });
    await mkdir(dirname(this.filePath), { recursive: true, mode: 0o700 });
    const tmp = `${this.filePath}.${randomUUID()}.tmp`;
    try {
      await writeFile(tmp, JSON.stringify(state, null, 2) + "\n", { mode: 0o600 });
      await rename(tmp, this.filePath);
    } finally {
      await rm(tmp, { force: true }).catch(() => {});
    }
  }

  /**
   * Startup recovery: promotes any leftover `claimed` record from an interrupted prior process
   * to `uncertain` so the reconciliation backstop recovers it without risking duplicate sends.
   */
  async recoverPendingClaims(): Promise<number> {
    return this.runSerialized(async () => {
      if (this.disposed) return 0;
      const state = await this.ensureLoaded();
      let recovered = 0;
      const nowIso = new Date(this.now()).toISOString();
      for (const rec of state.records) {
        if (rec.status === "claimed") {
          rec.status = "uncertain";
          rec.deliveryReason = "interrupted_before_ack";
          rec.updatedAt = nowIso;
          recovered += 1;
        }
      }
      if (recovered > 0 || state.configInvalid !== this.isConfigInvalid()) {
        await this.persist(state);
      }
      return recovered;
    });
  }

  /** Records a config-parse health state immediately when isolated settings parsing fails. */
  async syncConfigHealth(): Promise<void> {
    await this.runSerialized(async () => {
      if (this.disposed) return;
      const state = await this.ensureLoaded();
      const invalid = this.isConfigInvalid();
      if (state.configInvalid !== invalid) {
        state.configInvalid = invalid;
        await this.persist(state);
      }
    });
  }

  async recordImmediate(input: ImmediateAlertInput): Promise<RsiAlertEmitOutcome> {
    if (this.disposed) {
      return { dispatched: false, reason: "disposed" };
    }
    const cfg = this.getConfig();
    if (isAntiRecursionSource(input.origin, { targetAgentId: cfg.targetAgentId, eventClass: input.eventClass })) {
      return { dispatched: false, reason: "anti_recursion" };
    }
    return this.emitThroughPipeline({
      eventClass: input.eventClass,
      code: input.code,
      detailCode: input.detailCode ?? "none",
      domainKey: input.domainKey ?? "default",
      dedupeKey: input.dedupeKey,
      countInWindow: 1,
      windowMinutes: cfg.windowMinutes,
      firstSeenAtMs: this.now(),
    });
  }

  async recordControlPlaneFailure(input: ControlPlaneFailureInput): Promise<RsiAlertEmitOutcome> {
    if (this.disposed) {
      return { dispatched: false, reason: "disposed" };
    }
    const cfg = this.getConfig();
    if (
      isAntiRecursionSource(input.origin, {
        targetAgentId: cfg.targetAgentId,
        eventClass: "control_plane_consecutive_failures",
      })
    ) {
      return { dispatched: false, reason: "anti_recursion" };
    }
    if (isTransientUpstreamError(input.error)) {
      return { dispatched: false, reason: "transient_upstream" };
    }

    const domain = sanitizeAlertToken(input.domainKey, "default");
    const streakKey = `${input.code}:${domain}`;
    const attemptId = sanitizeAlertToken(input.attemptId, randomUUID().slice(0, 12));
    const threshold =
      typeof input.thresholdOverride === "number" &&
      Number.isInteger(input.thresholdOverride) &&
      input.thresholdOverride >= 2
        ? input.thresholdOverride
        : cfg.consecutiveThreshold;

    return this.emitThroughPipeline({
      eventClass: "control_plane_consecutive_failures",
      code: input.code,
      detailCode: input.detailCode ?? "none",
      domainKey: domain,
      countInWindow: threshold,
      windowMinutes: cfg.windowMinutes,
      firstSeenAtMs: this.now(),
      streakGate: {
        streakKey,
        attemptId,
        threshold,
        instanceScoped: input.instanceScopedStreak === true,
      },
    });
  }

  /** Resets an active failure streak and exponential backoff level upon confirmed healthy recovery. */
  async recordControlPlaneSuccess(code: RuntimeAlertCode, domainKey = "default"): Promise<void> {
    if (this.disposed) return;
    const domain = sanitizeAlertToken(domainKey, "default");
    const streakKey = `${code}:${domain}`;
    this.instanceStreaks.delete(streakKey);
    await this.runSerialized(async () => {
      if (this.disposed) return;
      const state = await this.ensureLoaded();
      let changed = false;
      if (streakKey in state.streaks) {
        delete state.streaks[streakKey];
        changed = true;
      }
      for (const [fp, cd] of Object.entries(state.cooldowns)) {
        if (fp.endsWith(`:${code}:${domain}`) && cd.level > 0) {
          cd.level = 0;
          changed = true;
        }
      }
      if (changed) {
        await this.persist(state);
      }
    });
  }

  /**
   * Zero-timer process RSS hysteresis observer piggybacked on existing plugin callbacks.
   * Scoped strictly to the current process instance (never carries streaks across hot reloads).
   */
  async observeProcessMemory(rssBytes?: number): Promise<RsiAlertEmitOutcome | null> {
    if (this.disposed) return null;
    const rss =
      typeof rssBytes === "number" && Number.isFinite(rssBytes) && rssBytes >= 0
        ? rssBytes
        : process.memoryUsage().rss;
    const nowMs = this.now();
    if (rss >= PLUGIN_MEMORY_HIGH_WATER_BYTES) {
      if (
        this.lastHighMemorySampleAtMs > 0 &&
        nowMs - this.lastHighMemorySampleAtMs < PLUGIN_MEMORY_MIN_SAMPLE_SPACING_MS
      ) {
        return { dispatched: false, reason: "sample_spaced" };
      }
      this.lastHighMemorySampleAtMs = nowMs;
      this.hadHighMemorySample = true;
      const rssMb = Math.floor(rss / (1024 * 1024));
      const bucketMb = Math.floor(rssMb / 128) * 128;
      const timeBucket = Math.floor(nowMs / PLUGIN_MEMORY_MIN_SAMPLE_SPACING_MS);
      return this.recordControlPlaneFailure({
        code: "plugin_memory_drift",
        attemptId: `mem:${this.memoryInstanceKey}:${timeBucket}`,
        domainKey: this.memoryInstanceKey,
        detailCode: `rss_ge_${bucketMb}mb`,
        instanceScopedStreak: true,
      });
    }
    if (rss < PLUGIN_MEMORY_RESET_WATER_BYTES && this.hadHighMemorySample) {
      this.hadHighMemorySample = false;
      this.lastHighMemorySampleAtMs = 0;
      await this.recordControlPlaneSuccess("plugin_memory_drift", this.memoryInstanceKey);
      return { dispatched: false, reason: "memory_recovered" };
    }
    return null;
  }

  private async resolveSelfHostId(paseo: Paseo | null): Promise<string> {
    if (this.getSelfServerId) {
      const fromCb = await this.getSelfServerId().catch(() => null);
      if (fromCb && fromCb.trim()) return fromCb.trim();
    }
    if (paseo) {
      const hosts = await paseo.hosts.list().catch(() => null);
      if (hosts?.self?.serverId) return hosts.self.serverId;
    }
    return "local";
  }

  private async emitThroughPipeline(params: {
    readonly eventClass: RuntimeAlertClass;
    readonly code: RuntimeAlertCode;
    readonly detailCode: string;
    readonly domainKey: string;
    readonly dedupeKey?: string;
    readonly countInWindow: number;
    readonly windowMinutes: number;
    readonly firstSeenAtMs: number;
    readonly streakGate?: {
      readonly streakKey: string;
      readonly attemptId: string;
      readonly threshold: number;
      readonly instanceScoped?: boolean;
    };
  }): Promise<RsiAlertEmitOutcome> {
    const cfg = this.getConfig();
    const configInvalid = this.isConfigInvalid();
    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();
    const domain = sanitizeAlertToken(params.domainKey, "default");
    const detailCode = sanitizeAlertToken(params.detailCode, "none");
    const fingerprint = `${params.eventClass}:${params.code}:${domain}`;
    const dedupeToken = params.dedupeKey
      ? `${fingerprint}:${sha256Hex(params.dedupeKey).slice(0, 16)}`
      : null;

    const paseo = this.getPaseo();
    const selfHostId = await this.resolveSelfHostId(paseo);
    const shortHost = sanitizeAlertToken(selfHostId, "local").slice(0, 24);
    const eventDigest = sha256Hex(
      `${this.pluginId}:${selfHostId}:${fingerprint}:${dedupeToken ?? Math.floor(nowMs / 1000)}:${randomUUID()}`,
    ).slice(0, 16);
    const eventId = `rtalert:${sanitizeAlertToken(this.pluginId, "plugin")}:${params.code}:${eventDigest}`;
    const messageId = `runtime-alert:${sanitizeAlertToken(this.pluginId, "plugin")}:${sha256Hex(eventId).slice(0, 20)}`;

    // Phase 1: Atomically update streak (if any), check dedupe/cooldown, and persist `claimed`
    // in a SINGLE serialized transaction so a crash can never lose both the streak and the claim.
    let claimDecision: { proceed: boolean; reason: string; record?: RuntimeAlertRecord; prompt?: string } = {
      proceed: false,
      reason: "disabled",
    };

    await this.runSerialized(async () => {
      if (this.disposed) {
        claimDecision = { proceed: false, reason: "disposed" };
        return;
      }
      const state = await this.ensureLoaded();

      let effectiveCount = params.countInWindow;
      let effectiveFirstSeenMs = params.firstSeenAtMs;
      if (params.streakGate) {
        const { streakKey, attemptId, threshold, instanceScoped } = params.streakGate;
        const windowMs = params.windowMinutes * 60_000;
        const entry = instanceScoped
          ? (this.instanceStreaks.get(streakKey) ?? { attempts: [] })
          : (state.streaks[streakKey] ?? { attempts: [] });
        const fresh = entry.attempts.filter((a) => nowMs - a.atMs <= windowMs && a.atMs <= nowMs + 60_000);
        if (fresh.some((a) => a.attemptId === attemptId)) {
          if (instanceScoped) {
            this.instanceStreaks.set(streakKey, { attempts: fresh });
          } else {
            state.streaks[streakKey] = { attempts: fresh };
            await this.persist(state);
          }
          claimDecision = { proceed: false, reason: "below_threshold" };
          return;
        }
        fresh.push({ attemptId, atMs: nowMs });
        if (fresh.length < threshold) {
          if (instanceScoped) {
            this.instanceStreaks.set(streakKey, { attempts: fresh });
          } else {
            state.streaks[streakKey] = { attempts: fresh };
            await this.persist(state);
          }
          claimDecision = { proceed: false, reason: "below_threshold" };
          return;
        }
        effectiveCount = fresh.length;
        effectiveFirstSeenMs = Math.min(...fresh.map((a) => a.atMs));
        if (instanceScoped) {
          this.instanceStreaks.delete(streakKey);
        } else {
          delete state.streaks[streakKey];
        }
      }

      if (dedupeToken && state.dedupeKeys.includes(dedupeToken)) {
        if (params.streakGate) await this.persist(state);
        claimDecision = { proceed: false, reason: "duplicate_key" };
        return;
      }

      const existingCd = state.cooldowns[fingerprint];
      if (existingCd && nowMs < existingCd.untilMs) {
        if (params.streakGate) await this.persist(state);
        claimDecision = { proceed: false, reason: "fingerprint_cooldown" };
        return;
      }

      // Local storm spacing never suppresses unexpected_paid_api so control-plane noise cannot starve billing alerts.
      if (
        params.eventClass !== "unexpected_paid_api" &&
        state.lastNonCriticalWakeAtMs !== null &&
        nowMs - state.lastNonCriticalWakeAtMs < cfg.globalMinIntervalMinutes * 60_000
      ) {
        if (params.streakGate) await this.persist(state);
        claimDecision = { proceed: false, reason: "global_storm_cooldown" };
        return;
      }

      const nextLevel = existingCd ? Math.min(existingCd.level + 1, 3) : 0;
      const backoffMinutes = Math.min(
        MAX_BACKOFF_MINUTES,
        cfg.perFingerprintCooldownMinutes * 2 ** nextLevel,
      );
      const cooldownUntilMs = nowMs + backoffMinutes * 60_000;
      const cooldownUntilIso = new Date(cooldownUntilMs).toISOString();

      if (dedupeToken) {
        state.dedupeKeys.push(dedupeToken);
      }

      if (!cfg.enabled || configInvalid) {
        if (configInvalid && !state.configInvalid) {
          state.configInvalid = true;
          await this.persist(state);
        } else if (params.streakGate) {
          await this.persist(state);
        }
        claimDecision = {
          proceed: false,
          reason: configInvalid ? "config_invalid" : "disabled",
        };
        return;
      }

      const firstSeenIso = new Date(effectiveFirstSeenMs).toISOString();
      const prompt = formatRuntimeAlertPrompt({
        eventId,
        eventClass: params.eventClass,
        code: params.code,
        pluginId: this.pluginId,
        detailCode,
        countInWindow: effectiveCount,
        windowMinutes: params.windowMinutes,
        firstSeenAt: firstSeenIso,
        lastSeenAt: nowIso,
        sourceHostId: shortHost,
      });
      const payloadHash = sha256Hex(prompt).slice(0, 24);

      const record: RuntimeAlertRecord = {
        eventId,
        messageId,
        payloadHash,
        fingerprint,
        eventClass: params.eventClass,
        code: params.code,
        detailCode,
        pluginId: this.pluginId,
        sourceHostId: shortHost,
        countInWindow: effectiveCount,
        windowMinutes: params.windowMinutes,
        firstSeenAt: firstSeenIso,
        lastSeenAt: nowIso,
        status: "claimed",
        cooldownUntil: cooldownUntilIso,
        updatedAt: nowIso,
      };
      state.records.push(record);
      state.cooldowns[fingerprint] = {
        untilMs: cooldownUntilMs,
        level: nextLevel,
        lastEventId: eventId,
      };
      if (params.eventClass !== "unexpected_paid_api") {
        state.lastNonCriticalWakeAtMs = nowMs;
      }
      await this.persist(state);
      claimDecision = { proceed: true, reason: "claimed", record, prompt };
    });

    if (!claimDecision.proceed || !claimDecision.record || !claimDecision.prompt) {
      return { dispatched: false, reason: claimDecision.reason };
    }

    // Phase 2: Resolve strict target identity and send via queue (disposing remote client on exit).
    // Concurrent independent alerts remain free to claim and persist while a send is pending.
    let finalStatus: RuntimeAlertState = "uncertain";
    let deliveryReason = "unknown";
    try {
      const outcome = await this.deliverToConfiguredTarget({
        paseo,
        selfHostId,
        cfg,
        prompt: claimDecision.prompt,
        messageId,
      });
      finalStatus = outcome.status;
      deliveryReason = outcome.reason;
    } catch {
      finalStatus = "uncertain";
      deliveryReason = "send_error";
    }

    // Phase 3: Persist final 4-state transition atomically.
    await this.runSerialized(async () => {
      const state = await this.ensureLoaded();
      const target = state.records.find((r) => r.eventId === eventId);
      if (target) {
        target.status = finalStatus;
        target.deliveryReason = deliveryReason;
        target.updatedAt = new Date(this.now()).toISOString();
        await this.persist(state);
      }
    }).catch(() => {});

    return {
      dispatched: finalStatus === "queued_at_daemon",
      status: finalStatus,
      reason: deliveryReason,
      eventId,
    };
  }

  private async deliverToConfiguredTarget(params: {
    readonly paseo: Paseo | null;
    readonly selfHostId: string;
    readonly cfg: RuntimeAlertsPolicy;
    readonly prompt: string;
    readonly messageId: string;
  }): Promise<{ readonly status: RuntimeAlertState; readonly reason: string }> {
    const { paseo, selfHostId, cfg, prompt, messageId } = params;
    if (!paseo) {
      return { status: "failed_remote", reason: "paseo_unavailable" };
    }
    const targetAgentId = cfg.targetAgentId.trim();
    const targetBotMatch = cfg.targetBotMatch.trim();
    const targetServerId = cfg.targetServerId.trim();
    if (!targetAgentId && !targetBotMatch) {
      return { status: "config_target_invalid", reason: "missing_target_spec" };
    }

    const isRemote = Boolean(targetServerId && targetServerId !== selfHostId);
    let remoteClient: Paseo | null = null;
    if (isRemote) {
      if (typeof paseo.hosts?.client !== "function") {
        return { status: "failed_remote", reason: "remote_client_unsupported" };
      }
      try {
        remoteClient = await paseo.hosts.client(targetServerId);
      } catch {
        return { status: "failed_remote", reason: "remote_host_unreachable" };
      }
      if (!remoteClient) {
        return { status: "failed_remote", reason: "remote_host_offline" };
      }
    }

    const targetApi = remoteClient ?? paseo;
    try {
      let resolvedAgentId: string | null = null;
      if (targetAgentId) {
        let refreshed: Awaited<ReturnType<ReturnType<Paseo["agents"]["ref"]>["refresh"]>> | null = null;
        try {
          refreshed = await targetApi.agents.ref(targetAgentId).refresh();
        } catch {
          return isRemote
            ? { status: "failed_remote", reason: "target_refresh_failed" }
            : { status: "config_target_invalid", reason: "target_refresh_failed" };
        }
        const live = refreshed?.agent;
        if (!live || live.id !== targetAgentId || !isLiveResidentBotAgent(live)) {
          return { status: "config_target_invalid", reason: "target_agent_not_live_bot" };
        }
        resolvedAgentId = live.id;
      } else {
        const matches: AgentEntry["agent"][] = [];
        let cursor: string | null | undefined;
        const seenCursors = new Set<string>();
        let pages = 0;
        let complete = true;
        const needle = targetBotMatch.toLowerCase();
        while (pages < MAX_TARGET_PAGES) {
          pages += 1;
          let page;
          try {
            page = await targetApi.agents.list({
              includeBackground: true,
              page: cursor ? { limit: 100, cursor } : { limit: 100 },
            });
          } catch {
            return isRemote
              ? { status: "failed_remote", reason: "target_list_failed" }
              : { status: "config_target_invalid", reason: "target_list_failed" };
          }
          for (const entry of page.entries) {
            const agent = entry.agent;
            if (!isLiveResidentBotAgent(agent)) continue;
            const bot = residentBot(agent);
            if (!bot) continue;
            const name = botDisplayName(bot, { agentTitle: agent.title }).toLowerCase();
            if (name === needle || name.includes(needle)) {
              matches.push(agent);
            }
          }
          if (!page.pageInfo?.hasMore || !page.pageInfo.nextCursor) break;
          if (seenCursors.has(page.pageInfo.nextCursor)) {
            complete = false;
            break;
          }
          seenCursors.add(page.pageInfo.nextCursor);
          cursor = page.pageInfo.nextCursor;
          if (pages === MAX_TARGET_PAGES) complete = false;
        }
        if (!complete) {
          return { status: "config_target_invalid", reason: "incomplete_target_scan" };
        }
        const uniqueIds = Array.from(new Set(matches.map((m) => m.id)));
        if (uniqueIds.length !== 1) {
          return {
            status: "config_target_invalid",
            reason: uniqueIds.length === 0 ? "target_bot_not_found" : "target_bot_ambiguous",
          };
        }
        resolvedAgentId = uniqueIds[0]!;
      }

      await targetApi.agents.ref(resolvedAgentId).send(prompt, {
        activeTurnBehavior: "queue",
        messageId,
      });
      return { status: "queued_at_daemon", reason: "queued" };
    } finally {
      const disposable = remoteClient as { dispose?: () => Promise<void> } | null;
      await disposable?.dispose?.().catch(() => {});
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    const pending = WRITE_CHAINS.get(this.filePath);
    if (pending) {
      await pending.catch(() => {});
    }
  }
}
