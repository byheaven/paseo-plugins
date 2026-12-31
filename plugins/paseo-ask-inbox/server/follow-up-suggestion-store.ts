import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { PluginHandlerContext, PluginHookAgent } from "@getpaseo/plugin/server";
import { z } from "zod";
import { isHiddenHelperAgent } from "../shared/bot-identity";
import { isCompactionTurnId } from "../shared/compaction";
import {
  extractTurnFollowUpSuggestion,
  type FollowUpSuggestion,
  type FollowUpSuggestionEvent,
} from "../shared/follow-up-suggestion";
import type { ProjectedTimelineRow } from "../shared/types";

type Paseo = PluginHandlerContext["paseo"];

const MAX_TRACKED_AGENTS = 200;
const MAX_DISMISSED_IDS_PER_AGENT = 12;
const DEFAULT_PROJECTION_RETRY_DELAY_MS = 250;

const persistedDismissedSchema = z.object({
  version: z.literal(1),
  agents: z.record(z.string(), z.array(z.string().min(1).max(160)).max(MAX_DISMISSED_IDS_PER_AGENT)),
});

interface AgentSlot {
  workspaceId: string | null;
  hydrated: boolean;
  generation: number;
  version: number;
  suggestion: FollowUpSuggestion | null;
  readonly listeners: Set<(event: FollowUpSuggestionEvent) => void>;
}

export interface ServerFollowUpSuggestionStoreOptions {
  readonly stateFilePath: string;
  readonly retryDelayMs?: number;
}

export class ServerFollowUpSuggestionStore {
  private readonly stateFilePath: string;
  private readonly retryDelayMs: number;
  private readonly slots = new Map<string, AgentSlot>();
  private readonly dismissedByAgent = new Map<string, string[]>();
  private readonly pendingHydrations = new Map<string, Promise<FollowUpSuggestionEvent>>();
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
      const parsed = persistedDismissedSchema.safeParse(JSON.parse(raw));
      if (!parsed.success) return;
      for (const [agentId, ids] of Object.entries(parsed.data.agents)) {
        const existing = this.dismissedByAgent.get(agentId) ?? [];
        const merged = Array.from(new Set([...ids, ...existing])).slice(-MAX_DISMISSED_IDS_PER_AGENT);
        if (merged.length > 0) this.dismissedByAgent.set(agentId, merged);
      }
      this.trimDismissedMap();
    } catch {
      // Missing or unreadable state starts clean without blocking turns.
    }
  }

  private persistDismissed(): Promise<void> {
    const snapshot: Record<string, string[]> = {};
    for (const [agentId, ids] of this.dismissedByAgent.entries()) {
      if (ids.length > 0) snapshot[agentId] = ids.slice(-MAX_DISMISSED_IDS_PER_AGENT);
    }
    const payload = JSON.stringify({ version: 1 as const, agents: snapshot });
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

  private emit(slot: AgentSlot): void {
    const event: FollowUpSuggestionEvent = {
      version: slot.version,
      suggestion: slot.suggestion,
    };
    for (const listener of slot.listeners) {
      listener(event);
    }
  }

  private setSlotSuggestion(slot: AgentSlot, suggestion: FollowUpSuggestion | null, hydrated: boolean): void {
    const prevId = slot.suggestion?.id ?? null;
    const nextId = suggestion?.id ?? null;
    const prevQuestion = slot.suggestion?.question ?? null;
    const nextQuestion = suggestion?.question ?? null;
    slot.hydrated = hydrated;
    if (prevId === nextId && prevQuestion === nextQuestion) return;
    slot.suggestion = suggestion;
    slot.version += 1;
    this.emit(slot);
  }

  getSnapshot(agentId: string): FollowUpSuggestionEvent {
    const slot = this.slots.get(agentId);
    if (!slot) return { version: 0, suggestion: null };
    return { version: slot.version, suggestion: slot.suggestion };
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
    slot.generation += 1;
    this.setSlotSuggestion(slot, null, true);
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

    // Advance generation synchronously before any await so concurrent turn.before/after cannot race.
    const gen = ++slot.generation;

    if (outcomeKind !== "completed" || !turnId) {
      this.setSlotSuggestion(slot, null, true);
      return;
    }

    await this.ensureLoaded();
    if (this.disposed || slot.generation !== gen) return;

    const suggestion = await this.readTurnSuggestionWithRetry(paseo, agent.id, turnId, () =>
      this.disposed || slot.generation !== gen,
    );
    if (this.disposed || slot.generation !== gen) return;

    const visible = suggestion && !this.isDismissed(agent.id, suggestion.id) ? suggestion : null;
    this.setSlotSuggestion(slot, visible, true);
  }

  private async readTurnSuggestionWithRetry(
    paseo: Paseo,
    agentId: string,
    turnId: string,
    isStale: () => boolean,
  ): Promise<FollowUpSuggestion | null> {
    const handle = paseo.agents.ref(agentId);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (isStale()) return null;
      let page: { entries?: readonly ProjectedTimelineRow[]; error?: unknown } | null = null;
      try {
        page = await handle.timeline.refetch({
          direction: "tail",
          projection: "projected",
          limit: 16,
        });
      } catch {
        return null;
      }
      if (isStale() || !page || page.error || !Array.isArray(page.entries)) return null;
      const hasTurnAssistant = page.entries.some(
        (row) => row.turnId === turnId && row.item.type === "assistant_message",
      );
      if (hasTurnAssistant) {
        return extractTurnFollowUpSuggestion(page.entries, turnId);
      }
      if (attempt === 0 && this.retryDelayMs > 0) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, this.retryDelayMs);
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
        isHiddenHelperAgent(agent) ||
        agent.status === "running" ||
        agent.status === "initializing"
      ) {
        this.setSlotSuggestion(slot, null, true);
        return this.getSnapshot(agentId);
      }
      if (agent.workspaceId) slot.workspaceId = agent.workspaceId;

      const page = await handle.timeline
        .refetch({ direction: "tail", projection: "projected", limit: 16 })
        .catch(() => null);
      if (this.disposed || slot.generation !== gen) return this.getSnapshot(agentId);
      if (!page || page.error || !Array.isArray(page.entries)) {
        slot.hydrated = true;
        return this.getSnapshot(agentId);
      }
      const extracted = extractTurnFollowUpSuggestion(page.entries, null);
      const visible = extracted && !this.isDismissed(agentId, extracted.id) ? extracted : null;
      this.setSlotSuggestion(slot, visible, true);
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
      await this.persistDismissed();
    }
    return { ok: true };
  }

  onAgentArchived(agentId: string): void {
    const slot = this.slots.get(agentId);
    if (slot) {
      slot.generation += 1;
      this.setSlotSuggestion(slot, null, true);
      if (slot.listeners.size === 0) this.slots.delete(agentId);
    }
    if (this.dismissedByAgent.delete(agentId)) {
      void this.persistDismissed();
    }
  }

  clearWorkspace(workspaceId: string): void {
    if (!workspaceId) return;
    let dismissedChanged = false;
    for (const [agentId, slot] of this.slots.entries()) {
      if (slot.workspaceId !== workspaceId) continue;
      slot.generation += 1;
      this.setSlotSuggestion(slot, null, true);
      if (slot.listeners.size === 0) this.slots.delete(agentId);
      if (this.dismissedByAgent.delete(agentId)) dismissedChanged = true;
    }
    if (dismissedChanged) {
      void this.persistDismissed();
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
  }
}
