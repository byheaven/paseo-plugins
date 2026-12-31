import { createHash } from "node:crypto";
import { mkdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import type { PluginHandlerContext, PluginHookAgent } from "@getpaseo/plugin/server";
import { z } from "zod";
import { isHiddenHelperAgent } from "../shared/bot-identity";
import { isCompactionTurnId } from "../shared/compaction";
import {
  ASK_INBOX_FOLLOW_UP_SIBLING_META_KEY,
  deriveFollowUpTopicTitle,
  extractTurnFollowUpSuggestion,
  isCardAnswerTurn,
  isCardAnswerTurnId,
  isCardAnswerUserMessage,
  type FollowUpSuggestion,
  type FollowUpSuggestionEvent,
} from "../shared/follow-up-suggestion";
import { isCompactionUserMessage } from "../shared/compaction";
import { isSystemEnvelope } from "../shared/question-parser";
import type { ProjectedTimelineRow } from "../shared/types";

type Paseo = PluginHandlerContext["paseo"];

const MAX_TRACKED_AGENTS = 200;
const MAX_DISMISSED_IDS_PER_AGENT = 12;
const MAX_SPAWNED_RECORDS = 200;
const MAX_PENDING_CARD_ANSWERS = 16;
const PENDING_CARD_ANSWER_TTL_MS = 60_000;
const DEFAULT_PROJECTION_RETRY_DELAY_MS = 250;
const TIMELINE_TAIL_TURN_LIMIT = 6;

const persistedSpawnedEntrySchema = z.object({
  agentId: z.string().min(1).max(128),
  workspaceId: z.string().max(128).nullable(),
  botId: z.string().max(64).nullable(),
  createdAtMs: z.number().int().nonnegative(),
});

type PersistedSpawnedEntry = z.output<typeof persistedSpawnedEntrySchema>;

const persistedDismissedV1Schema = z.object({
  version: z.literal(1),
  agents: z.record(z.string(), z.array(z.string().min(1).max(160)).max(MAX_DISMISSED_IDS_PER_AGENT)),
});

const persistedDismissedV2Schema = z.object({
  version: z.literal(2),
  agents: z.record(z.string(), z.array(z.string().min(1).max(160)).max(MAX_DISMISSED_IDS_PER_AGENT)),
  spawned: z.record(z.string(), persistedSpawnedEntrySchema).optional(),
});

const persistedStateSchema = z.union([persistedDismissedV2Schema, persistedDismissedV1Schema]);

interface PendingCardAnswerMark {
  readonly token: string;
  readonly recordedAtMs: number;
}

interface AgentSlot {
  workspaceId: string | null;
  hydrated: boolean;
  generation: number;
  version: number;
  suggestion: FollowUpSuggestion | null;
  retainedDuringActiveTurn: boolean;
  activeCardAnswerTurnId: string | null;
  pendingCardAnswers: PendingCardAnswerMark[];
  readonly listeners: Set<(event: FollowUpSuggestionEvent) => void>;
}

export interface FollowUpTopicBotService {
  whenReady?: () => Promise<void>;
  findActiveBotIdForAgent(agentId: string): string | null;
  createSideTopic(
    botId: string,
    title: string | undefined,
    paseo: Paseo,
    options?: {
      readonly agentId?: string;
      readonly idempotencyKey?: string;
      readonly initialPrompt?: string;
      readonly clientMessageId?: string;
    },
  ): Promise<{
    ok: boolean;
    agentId?: string;
    workspaceId?: string | null;
    deduplicated?: boolean;
    error?: string;
  }>;
}

export interface SpawnFollowUpTopicResult {
  readonly ok: boolean;
  readonly agentId?: string;
  readonly workspaceId?: string | null;
  readonly botId?: string | null;
  readonly deduplicated?: boolean;
  readonly stale?: boolean;
  readonly error?: string;
}

export interface ServerFollowUpSuggestionStoreOptions {
  readonly stateFilePath: string;
  readonly retryDelayMs?: number;
}

function deterministicUuid(seed: string): string {
  const digest = createHash("sha256").update(seed).digest();
  digest[6] = (digest[6]! & 0x0f) | 0x50;
  digest[8] = (digest[8]! & 0x3f) | 0x80;
  const hex = digest.subarray(0, 16).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function normalizeDirPath(rawPath: string | null | undefined): string {
  if (!rawPath || !rawPath.trim()) return "";
  return resolve(rawPath).replace(/[\\/]+$/, "");
}

async function resolveComparableDir(rawPath: string | null | undefined): Promise<string> {
  const normalized = normalizeDirPath(rawPath);
  if (!normalized) return "";
  try {
    return normalizeDirPath(await realpath(normalized));
  } catch {
    return normalized;
  }
}

async function resolveSiblingAgentConfig(
  sourceAgent: {
    readonly provider?: string | null;
    readonly model?: string | null;
    readonly currentModeId?: string | null;
    readonly thinkingOptionId?: string | null;
  },
  paseo: Paseo,
): Promise<{
  provider: string;
  modeId?: string;
  thinkingOptionId?: string;
}> {
  const rawProvider = sourceAgent.provider?.trim() ?? "";
  const rawModel = sourceAgent.model?.trim() ?? "";
  let providerModel = "";

  if (rawProvider.includes("/")) {
    const idx = rawProvider.indexOf("/");
    if (idx > 0 && idx < rawProvider.length - 1) {
      providerModel = rawProvider;
    }
  } else if (rawProvider && rawModel) {
    providerModel = `${rawProvider}/${rawModel}`;
  } else {
    const snapshot = await paseo.providers.snapshot().catch(() => null);
    const providers = snapshot?.entries ?? [];
    const targetProvider = rawProvider
      ? providers.find((entry) => entry.provider === rawProvider)
      : providers.find((entry) => entry.enabled && entry.status === "ready") ?? providers[0];
    if (!targetProvider) {
      throw new Error(
        rawProvider
          ? `Provider "${rawProvider}" is not available on this host`
          : "No available agent provider found on this host",
      );
    }
    const selectable = (targetProvider.models ?? []).filter((m) => m.isSelectable !== false);
    const chosenModel =
      selectable.find((m) => m.isDefault)?.id ??
      selectable[0]?.id ??
      targetProvider.models?.[0]?.id;
    if (!chosenModel) {
      throw new Error(`Provider "${targetProvider.provider}" has no selectable model configured`);
    }
    providerModel = `${targetProvider.provider}/${chosenModel}`;
  }

  return {
    provider: providerModel,
    ...(sourceAgent.currentModeId?.trim() ? { modeId: sourceAgent.currentModeId.trim() } : {}),
    ...(sourceAgent.thinkingOptionId?.trim()
      ? { thinkingOptionId: sourceAgent.thinkingOptionId.trim() }
      : {}),
  };
}

export class ServerFollowUpSuggestionStore {
  private readonly stateFilePath: string;
  private readonly retryDelayMs: number;
  private readonly slots = new Map<string, AgentSlot>();
  private readonly dismissedByAgent = new Map<string, string[]>();
  private readonly spawnedByKey = new Map<string, PersistedSpawnedEntry>();
  private readonly pendingHydrations = new Map<string, Promise<FollowUpSuggestionEvent>>();
  private readonly inFlightSpawns = new Map<string, Promise<SpawnFollowUpTopicResult>>();
  private loadPromise: Promise<void> | null = null;
  private saveChain: Promise<void> = Promise.resolve();
  private disposed = false;

  constructor(options: ServerFollowUpSuggestionStoreOptions) {
    this.stateFilePath = options.stateFilePath;
    this.retryDelayMs = options.retryDelayMs ?? DEFAULT_PROJECTION_RETRY_DELAY_MS;
  }

  private ensureLoaded(): Promise<void> {
    if (!this.loadPromise) {
      this.loadPromise = this.loadFromDisk();
    }
    return this.loadPromise;
  }

  private async loadFromDisk(): Promise<void> {
    try {
      const raw = await readFile(this.stateFilePath, "utf8");
      const parsed = persistedStateSchema.safeParse(JSON.parse(raw));
      if (!parsed.success) return;
      for (const [agentId, ids] of Object.entries(parsed.data.agents)) {
        const existing = this.dismissedByAgent.get(agentId) ?? [];
        const merged = Array.from(new Set([...ids, ...existing])).slice(-MAX_DISMISSED_IDS_PER_AGENT);
        if (merged.length > 0) this.dismissedByAgent.set(agentId, merged);
      }
      if (parsed.data.version === 2 && parsed.data.spawned) {
        for (const [key, entry] of Object.entries(parsed.data.spawned)) {
          if (!this.spawnedByKey.has(key)) {
            this.spawnedByKey.set(key, entry);
          }
        }
      }
      this.trimDismissedMap();
      this.trimSpawnedMap();
    } catch {
      // Missing or unreadable state starts clean without blocking turns.
    }
  }

  private persistState(): Promise<void> {
    const agents: Record<string, string[]> = {};
    for (const [agentId, ids] of this.dismissedByAgent.entries()) {
      if (ids.length > 0) agents[agentId] = ids.slice(-MAX_DISMISSED_IDS_PER_AGENT);
    }
    const spawned: Record<string, PersistedSpawnedEntry> = {};
    for (const [key, entry] of this.spawnedByKey.entries()) {
      spawned[key] = entry;
    }
    const payload = JSON.stringify({
      version: 2 as const,
      agents,
      ...(Object.keys(spawned).length > 0 ? { spawned } : {}),
    });
    const run = async () => {
      const tmp = `${this.stateFilePath}.${process.pid}.${Date.now()}.tmp`;
      try {
        await mkdir(dirname(this.stateFilePath), { recursive: true, mode: 0o700 });
        await writeFile(tmp, payload, { encoding: "utf8", mode: 0o600 });
        await rename(tmp, this.stateFilePath);
      } catch {
        await rm(tmp, { force: true }).catch(() => {});
      }
    };
    this.saveChain = this.saveChain.then(run, run);
    return this.saveChain;
  }

  private trimDismissedMap(): void {
    while (this.dismissedByAgent.size > MAX_TRACKED_AGENTS) {
      const oldest = this.dismissedByAgent.keys().next().value;
      if (!oldest) break;
      this.dismissedByAgent.delete(oldest);
    }
  }

  private trimSpawnedMap(): void {
    while (this.spawnedByKey.size > MAX_SPAWNED_RECORDS) {
      const oldest = this.spawnedByKey.keys().next().value;
      if (!oldest) break;
      this.spawnedByKey.delete(oldest);
    }
  }

  private trimSlots(): void {
    for (const [agentId, slot] of this.slots) {
      if (this.slots.size <= MAX_TRACKED_AGENTS) return;
      if (slot.listeners.size === 0) this.slots.delete(agentId);
    }
  }

  private getOrCreateSlot(agentId: string): AgentSlot {
    let slot = this.slots.get(agentId);
    if (!slot) {
      slot = {
        workspaceId: null,
        hydrated: false,
        generation: 0,
        version: 0,
        suggestion: null,
        retainedDuringActiveTurn: false,
        activeCardAnswerTurnId: null,
        pendingCardAnswers: [],
        listeners: new Set(),
      };
      this.slots.set(agentId, slot);
      this.trimSlots();
    } else {
      // Refresh insertion order for bounded LRU eviction.
      this.slots.delete(agentId);
      this.slots.set(agentId, slot);
    }
    return slot;
  }

  private isDismissed(agentId: string, suggestionId: string): boolean {
    return this.dismissedByAgent.get(agentId)?.includes(suggestionId) ?? false;
  }

  private recordDismissed(agentId: string, suggestionId: string): boolean {
    const prev = this.dismissedByAgent.get(agentId) ?? [];
    if (prev.includes(suggestionId)) return false;
    const next = [...prev, suggestionId].slice(-MAX_DISMISSED_IDS_PER_AGENT);
    this.dismissedByAgent.delete(agentId);
    this.dismissedByAgent.set(agentId, next);
    this.trimDismissedMap();
    return true;
  }

  private recordSpawned(spawnKey: string, entry: PersistedSpawnedEntry): void {
    this.spawnedByKey.delete(spawnKey);
    this.spawnedByKey.set(spawnKey, entry);
    this.trimSpawnedMap();
  }

  private prunePendingCardAnswers(slot: AgentSlot, nowMs = Date.now()): void {
    slot.pendingCardAnswers = slot.pendingCardAnswers
      .filter((entry) => nowMs - entry.recordedAtMs <= PENDING_CARD_ANSWER_TTL_MS)
      .slice(-MAX_PENDING_CARD_ANSWERS);
  }

  markCardAnswerDispatching(agentId: string, token?: string): void {
    if (this.disposed || !agentId) return;
    const slot = this.getOrCreateSlot(agentId);
    const nowMs = Date.now();
    this.prunePendingCardAnswers(slot, nowMs);
    const effectiveToken = token?.trim() || `anon-${nowMs}-${slot.pendingCardAnswers.length}`;
    if (token?.trim() && slot.pendingCardAnswers.some((entry) => entry.token === effectiveToken)) {
      return;
    }
    slot.pendingCardAnswers.push({ token: effectiveToken, recordedAtMs: nowMs });
  }

  clearPendingCardAnswer(agentId: string, token: string): void {
    if (!agentId || !token) return;
    const slot = this.slots.get(agentId);
    if (!slot) return;
    slot.pendingCardAnswers = slot.pendingCardAnswers.filter((entry) => entry.token !== token);
  }

  private emit(slot: AgentSlot): void {
    const event: FollowUpSuggestionEvent = {
      version: slot.version,
      suggestion: slot.suggestion,
      ...(slot.retainedDuringActiveTurn ? { retainedDuringActiveTurn: true } : {}),
    };
    for (const listener of slot.listeners) {
      listener(event);
    }
  }

  private setSlotSuggestion(
    slot: AgentSlot,
    suggestion: FollowUpSuggestion | null,
    hydrated: boolean,
    retainedDuringActiveTurn = false,
  ): void {
    const effectiveRetained = suggestion !== null && retainedDuringActiveTurn;
    const prevId = slot.suggestion?.id ?? null;
    const nextId = suggestion?.id ?? null;
    const prevQuestion = slot.suggestion?.question ?? null;
    const nextQuestion = suggestion?.question ?? null;
    const prevRetained = slot.retainedDuringActiveTurn;
    slot.hydrated = hydrated;
    if (
      prevId === nextId &&
      prevQuestion === nextQuestion &&
      prevRetained === effectiveRetained
    ) {
      return;
    }
    slot.suggestion = suggestion;
    slot.retainedDuringActiveTurn = effectiveRetained;
    slot.version += 1;
    this.emit(slot);
  }

  getSnapshot(agentId: string): FollowUpSuggestionEvent {
    const slot = this.slots.get(agentId);
    if (!slot) return { version: 0, suggestion: null };
    return {
      version: slot.version,
      suggestion: slot.suggestion,
      ...(slot.retainedDuringActiveTurn ? { retainedDuringActiveTurn: true } : {}),
    };
  }

  subscribe(agentId: string, listener: (event: FollowUpSuggestionEvent) => void): () => void {
    const slot = this.getOrCreateSlot(agentId);
    slot.listeners.add(listener);
    return () => {
      slot.listeners.delete(listener);
      this.trimSlots();
    };
  }

  onTurnBefore(agentId: string, turnId: string | null): void {
    if (this.disposed || !agentId) return;
    if (isCompactionTurnId(turnId)) return;
    const slot = this.getOrCreateSlot(agentId);
    this.prunePendingCardAnswers(slot);
    const matchesTurnId = isCardAnswerTurnId(turnId);
    const hasPendingMark = slot.pendingCardAnswers.length > 0;
    if (matchesTurnId || hasPendingMark) {
      if (hasPendingMark) {
        const matchedIdx = turnId
          ? slot.pendingCardAnswers.findIndex((entry) => turnId.includes(entry.token))
          : -1;
        slot.pendingCardAnswers.splice(matchedIdx >= 0 ? matchedIdx : 0, 1);
      }
      slot.activeCardAnswerTurnId = turnId ?? "__pending__";
      slot.generation += 1;
      this.setSlotSuggestion(slot, slot.suggestion, slot.hydrated || slot.suggestion !== null, Boolean(slot.suggestion));
      return;
    }
    slot.activeCardAnswerTurnId = null;
    slot.generation += 1;
    this.setSlotSuggestion(slot, null, true, false);
  }

  async onTurnAfter(params: {
    readonly agent: Pick<PluginHookAgent, "id" | "workspaceId" | "background" | "metadata">;
    readonly turnId: string | null;
    readonly outcomeKind: string;
    readonly paseo: Paseo;
  }): Promise<void> {
    if (this.disposed) return;
    const { agent, turnId, outcomeKind, paseo } = params;
    if (!agent.id || agent.background || isHiddenHelperAgent(agent)) return;
    if (isCompactionTurnId(turnId)) return;

    const slot = this.getOrCreateSlot(agent.id);
    if (agent.workspaceId) slot.workspaceId = agent.workspaceId;

    const priorSuggestion = slot.suggestion;
    const wasMarkedCardAnswer = Boolean(
      isCardAnswerTurnId(turnId) ||
        (turnId && slot.activeCardAnswerTurnId === turnId) ||
        slot.activeCardAnswerTurnId === "__pending__",
    );
    slot.activeCardAnswerTurnId = null;

    // Advance generation synchronously before any await so concurrent turn.before/after cannot race.
    const gen = ++slot.generation;

    if (outcomeKind !== "completed" || !turnId) {
      this.setSlotSuggestion(slot, null, true, false);
      return;
    }

    await this.ensureLoaded();
    if (this.disposed || slot.generation !== gen) return;

    const entries = await this.readTurnEntriesWithRetry(paseo, agent.id, turnId, () =>
      this.disposed || slot.generation !== gen,
    );
    if (this.disposed || slot.generation !== gen) return;

    if (!entries) {
      const retained =
        wasMarkedCardAnswer && priorSuggestion && !this.isDismissed(agent.id, priorSuggestion.id)
          ? priorSuggestion
          : null;
      this.setSlotSuggestion(slot, retained, true, false);
      return;
    }

    const turnSuggestion = extractTurnFollowUpSuggestion(entries, turnId);
    if (turnSuggestion) {
      const visible = !this.isDismissed(agent.id, turnSuggestion.id) ? turnSuggestion : null;
      this.setSlotSuggestion(slot, visible, true, false);
      return;
    }

    const turnHasOrdinaryUser = entries.some(
      (row) =>
        row.turnId === turnId &&
        row.item.type === "user_message" &&
        !isCompactionUserMessage(row.item) &&
        !isCardAnswerUserMessage(row.item) &&
        !(typeof row.item.text === "string" && isSystemEnvelope(row.item.text)),
    );
    const verifiedCardAnswerTurn =
      !turnHasOrdinaryUser && (isCardAnswerTurn(entries, turnId) || wasMarkedCardAnswer);

    if (verifiedCardAnswerTurn) {
      const recovered = extractTurnFollowUpSuggestion(entries, null) ?? priorSuggestion;
      const visible = recovered && !this.isDismissed(agent.id, recovered.id) ? recovered : null;
      this.setSlotSuggestion(slot, visible, true, false);
      return;
    }

    this.setSlotSuggestion(slot, null, true, false);
  }

  private async readTurnEntriesWithRetry(
    paseo: Paseo,
    agentId: string,
    turnId: string,
    isStale: () => boolean,
  ): Promise<readonly ProjectedTimelineRow[] | null> {
    const handle = paseo.agents.ref(agentId);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (isStale()) return null;
      let page: { entries?: readonly ProjectedTimelineRow[]; error?: unknown } | null = null;
      try {
        page = await handle.timeline.refetch({
          direction: "tail",
          projection: "projected",
          limit: TIMELINE_TAIL_TURN_LIMIT,
          wholeTurns: true,
        });
      } catch {
        return null;
      }
      if (isStale() || !page || page.error || !Array.isArray(page.entries)) return null;
      const hasTurnAssistant = page.entries.some(
        (row) => row.turnId === turnId && row.item.type === "assistant_message",
      );
      if (hasTurnAssistant) {
        return page.entries;
      }
      if (attempt === 0 && this.retryDelayMs > 0) {
        await new Promise<void>((resolveDelay) => {
          const timer = setTimeout(resolveDelay, this.retryDelayMs);
          timer.unref?.();
        });
      }
    }
    return null;
  }

  async ensureHydrated(agentId: string, paseo: Paseo): Promise<FollowUpSuggestionEvent> {
    await this.ensureLoaded();
    if (this.disposed) return { version: 0, suggestion: null };
    const slot = this.getOrCreateSlot(agentId);
    if (slot.hydrated) return this.getSnapshot(agentId);

    const existing = this.pendingHydrations.get(agentId);
    if (existing) return existing;

    const gen = slot.generation;
    const run = (async (): Promise<FollowUpSuggestionEvent> => {
      const handle = paseo.agents.ref(agentId);
      const refreshed = await handle.refresh().catch(() => null);
      if (this.disposed || slot.generation !== gen) return this.getSnapshot(agentId);
      const agent = refreshed?.agent;
      if (
        !agent ||
        agent.id !== agentId ||
        agent.archivedAt ||
        agent.background ||
        isHiddenHelperAgent(agent)
      ) {
        this.setSlotSuggestion(slot, null, true, false);
        return this.getSnapshot(agentId);
      }
      if (agent.workspaceId) slot.workspaceId = agent.workspaceId;

      const isRunning = agent.status === "running" || agent.status === "initializing";
      const page = await handle.timeline
        .refetch({
          direction: "tail",
          projection: "projected",
          limit: TIMELINE_TAIL_TURN_LIMIT,
          wholeTurns: true,
        })
        .catch(() => null);
      if (this.disposed || slot.generation !== gen) return this.getSnapshot(agentId);
      if (!page || page.error || !Array.isArray(page.entries)) {
        if (isRunning) {
          this.setSlotSuggestion(slot, null, true, false);
        } else {
          slot.hydrated = true;
        }
        return this.getSnapshot(agentId);
      }

      if (isRunning) {
        this.prunePendingCardAnswers(slot);
        let trailingCardAnswerUser = false;
        for (let i = page.entries.length - 1; i >= 0; i -= 1) {
          const row = page.entries[i]!;
          if (row.item.type === "user_message") {
            trailingCardAnswerUser = isCardAnswerUserMessage(row.item);
            break;
          }
          if (row.item.type === "assistant_message") break;
        }
        const activeCardAnswerRunning =
          trailingCardAnswerUser ||
          slot.activeCardAnswerTurnId !== null ||
          slot.pendingCardAnswers.length > 0;
        if (!activeCardAnswerRunning) {
          this.setSlotSuggestion(slot, null, true, false);
          return this.getSnapshot(agentId);
        }
      }

      const extracted = extractTurnFollowUpSuggestion(page.entries, null);
      const visible = extracted && !this.isDismissed(agentId, extracted.id) ? extracted : null;
      this.setSlotSuggestion(slot, visible, true, isRunning && visible !== null);
      return this.getSnapshot(agentId);
    })();

    this.pendingHydrations.set(agentId, run);
    void run.finally(() => {
      if (this.pendingHydrations.get(agentId) === run) {
        this.pendingHydrations.delete(agentId);
      }
    });
    return run;
  }

  async dismiss(agentId: string, suggestionId: string): Promise<{ ok: boolean }> {
    await this.ensureLoaded();
    if (this.disposed || !agentId || !suggestionId) return { ok: false };
    const changed = this.recordDismissed(agentId, suggestionId);
    const slot = this.slots.get(agentId);
    if (slot && slot.suggestion?.id === suggestionId) {
      slot.generation += 1;
      this.setSlotSuggestion(slot, null, true);
    }
    if (changed) {
      await this.persistState();
    }
    return { ok: true };
  }

  async spawnTopic(params: {
    readonly agentId: string;
    readonly suggestionId: string;
    readonly paseo: Paseo;
    readonly botService: FollowUpTopicBotService;
  }): Promise<SpawnFollowUpTopicResult> {
    const { agentId, suggestionId } = params;
    if (this.disposed || !agentId || !suggestionId) {
      return { ok: false, error: "参数无效" };
    }
    const spawnKey = `${agentId}:${suggestionId}`;
    const inFlight = this.inFlightSpawns.get(spawnKey);
    if (inFlight) return inFlight;

    const run = this.spawnTopicInner(spawnKey, params);
    this.inFlightSpawns.set(spawnKey, run);
    void run.finally(() => {
      if (this.inFlightSpawns.get(spawnKey) === run) {
        this.inFlightSpawns.delete(spawnKey);
      }
    });
    return run;
  }

  private async spawnTopicInner(
    spawnKey: string,
    params: {
      readonly agentId: string;
      readonly suggestionId: string;
      readonly paseo: Paseo;
      readonly botService: FollowUpTopicBotService;
    },
  ): Promise<SpawnFollowUpTopicResult> {
    const { agentId, suggestionId, paseo, botService } = params;
    await this.ensureLoaded();
    if (this.disposed) return { ok: false, error: "插件正在关闭" };

    const targetAgentId = deterministicUuid(`ask-inbox:follow-up-topic:${spawnKey}`);
    const idempotencyKey = `ask-inbox:follow-up-topic:${spawnKey}`;
    const clientMessageId = deterministicUuid(`ask-inbox:follow-up-msg:${spawnKey}`);

    const finalizeSuccess = async (entry: PersistedSpawnedEntry, deduplicated: boolean) => {
      this.recordSpawned(spawnKey, entry);
      this.recordDismissed(agentId, suggestionId);
      const slot = this.slots.get(agentId);
      if (slot && slot.suggestion?.id === suggestionId) {
        slot.generation += 1;
        this.setSlotSuggestion(slot, null, true);
      }
      await this.persistState();
      return {
        ok: true,
        agentId: entry.agentId,
        workspaceId: entry.workspaceId,
        botId: entry.botId,
        ...(deduplicated ? { deduplicated: true } : {}),
      } satisfies SpawnFollowUpTopicResult;
    };

    // 1. Persisted replay recovery across retries and plugin restarts.
    const recorded = this.spawnedByKey.get(spawnKey);
    if (recorded) {
      const existing = await paseo.agents.ref(recorded.agentId).refresh().catch(() => null);
      if (existing?.agent?.id === recorded.agentId && !existing.agent.archivedAt) {
        return finalizeSuccess(
          {
            ...recorded,
            workspaceId: existing.agent.workspaceId ?? recorded.workspaceId,
          },
          true,
        );
      }
    }

    // 2. Crash-window recovery: daemon already created the deterministic target before local state flushed.
    const existingDeterministic = await paseo.agents.ref(targetAgentId).refresh().catch(() => null);
    if (existingDeterministic?.agent?.id === targetAgentId && !existingDeterministic.agent.archivedAt) {
      await botService.whenReady?.();
      const ownerBotId = botService.findActiveBotIdForAgent(agentId);
      if (ownerBotId) {
        await botService.createSideTopic(ownerBotId, undefined, paseo, { agentId: targetAgentId }).catch(() => {});
      }
      return finalizeSuccess(
        {
          agentId: targetAgentId,
          workspaceId: existingDeterministic.agent.workspaceId ?? null,
          botId: ownerBotId,
          createdAtMs: Date.now(),
        },
        true,
      );
    }

    // 3. Server-authoritative validation: suggestion must still be live on the source agent.
    if (!this.slots.get(agentId)?.hydrated) {
      await this.ensureHydrated(agentId, paseo);
    }
    const liveSuggestion = this.slots.get(agentId)?.suggestion ?? null;
    if (!liveSuggestion || liveSuggestion.id !== suggestionId) {
      return { ok: false, stale: true, error: "该追问建议已过期或已关闭" };
    }

    const sourceRefreshed = await paseo.agents.ref(agentId).refresh().catch(() => null);
    const sourceAgent = sourceRefreshed?.agent;
    if (!sourceAgent || sourceAgent.id !== agentId || sourceAgent.archivedAt) {
      return { ok: false, stale: true, error: "原会话不可用或已归档" };
    }
    const retainedAcrossCardTurn = this.slots.get(agentId)?.retainedDuringActiveTurn === true;
    if (
      (sourceAgent.status === "running" || sourceAgent.status === "initializing") &&
      !retainedAcrossCardTurn
    ) {
      return { ok: false, error: "当前会话正在运行，请等待本轮完成后再开启新话题" };
    }
    if ((sourceAgent.pendingPermissions?.length ?? 0) > 0) {
      return { ok: false, error: "当前会话有待审批操作，请先处理后再开启新话题" };
    }

    // 4. Route strictly by active Bot member index, never by workspaceId alone.
    await botService.whenReady?.();
    const botId = botService.findActiveBotIdForAgent(agentId);
    const topicTitle = deriveFollowUpTopicTitle(liveSuggestion.question);

    if (botId) {
      try {
        const created = await botService.createSideTopic(botId, topicTitle, paseo, {
          agentId: targetAgentId,
          idempotencyKey,
          initialPrompt: liveSuggestion.question,
          clientMessageId,
        });
        if (!created.ok || !created.agentId) {
          return { ok: false, error: created.error || "新建 Bot 旁路话题失败" };
        }
        return finalizeSuccess(
          {
            agentId: created.agentId,
            workspaceId: created.workspaceId ?? sourceAgent.workspaceId ?? null,
            botId,
            createdAtMs: Date.now(),
          },
          Boolean(created.deduplicated),
        );
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error && error.message ? error.message : "新建 Bot 旁路话题失败",
        };
      }
    }

    // 5. Non-Bot workspace thread: verify directory equality and stamp sibling guard metadata.
    const workspaceId = sourceAgent.workspaceId;
    if (!workspaceId) {
      return { ok: false, error: "当前会话未关联工作区，无法自动新建话题" };
    }
    const workspace = await paseo.workspaces.ref(workspaceId).refresh().catch(() => null);
    if (!workspace || workspace.id !== workspaceId || workspace.archivingAt) {
      return { ok: false, error: "当前工作区不可用或正在归档" };
    }
    const [sourceDir, workspaceDir] = await Promise.all([
      resolveComparableDir(sourceAgent.cwd),
      resolveComparableDir(workspace.workspaceDirectory),
    ]);
    if (sourceDir && workspaceDir && sourceDir !== workspaceDir) {
      return {
        ok: false,
        error: "当前会话目录与工作区根目录不一致，已避免静默切换目录",
      };
    }

    try {
      const config = await resolveSiblingAgentConfig(sourceAgent, paseo);
      const handle = await paseo.workspaces.ref(workspaceId).agents.create({
        agentId: targetAgentId,
        idempotencyKey,
        config,
        title: topicTitle,
        prompt: liveSuggestion.question,
        clientMessageId,
        background: false,
        metadata: {
          [ASK_INBOX_FOLLOW_UP_SIBLING_META_KEY]: true,
        },
      });
      return finalizeSuccess(
        {
          agentId: handle.id,
          workspaceId,
          botId: null,
          createdAtMs: Date.now(),
        },
        false,
      );
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error && error.message ? error.message : "新建话题失败",
      };
    }
  }

  onAgentArchived(agentId: string): void {
    const slot = this.slots.get(agentId);
    if (slot) {
      slot.generation += 1;
      this.setSlotSuggestion(slot, null, true);
      if (slot.listeners.size === 0) this.slots.delete(agentId);
    }
    let changed = this.dismissedByAgent.delete(agentId);
    for (const key of Array.from(this.spawnedByKey.keys())) {
      if (key.startsWith(`${agentId}:`)) {
        this.spawnedByKey.delete(key);
        changed = true;
      }
    }
    if (changed) {
      void this.persistState();
    }
  }

  clearWorkspace(workspaceId: string): void {
    if (!workspaceId) return;
    let changed = false;
    for (const [agentId, slot] of this.slots.entries()) {
      if (slot.workspaceId !== workspaceId) continue;
      slot.generation += 1;
      this.setSlotSuggestion(slot, null, true);
      if (slot.listeners.size === 0) this.slots.delete(agentId);
      if (this.dismissedByAgent.delete(agentId)) changed = true;
      for (const key of Array.from(this.spawnedByKey.keys())) {
        if (key.startsWith(`${agentId}:`)) {
          this.spawnedByKey.delete(key);
          changed = true;
        }
      }
    }
    if (changed) {
      void this.persistState();
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    await this.saveChain.catch(() => {});
    for (const slot of this.slots.values()) {
      slot.listeners.clear();
    }
    this.slots.clear();
    this.pendingHydrations.clear();
    this.inFlightSpawns.clear();
  }
}
