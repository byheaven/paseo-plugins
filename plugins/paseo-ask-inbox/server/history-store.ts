import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir, hostname } from "node:os";
import { dirname, join } from "node:path";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { StoreMutations } from "./store-mutations";
import { z } from "zod";
import {
  HISTORY_LEDGER_MAX_ITEMS_PER_HOST,
  fitHistoryRecordWithinByteLimit,
  historyLedgerRecordSchema,
  normalizeHistoryLedgerRecord,
  pruneHistoryRecords,
  type HistoryLedgerRecord,
  type HostHistorySnapshot,
} from "../shared/history";
import {
  mergeQuestionFeedbackMaps,
  type DecisionFeedbackRecord,
} from "../shared/decision-feedback";
import { mergeSpinOffDispatch, type AskCardSpinOffDispatch } from "../shared/spin-off";
import { shortHostLabel } from "../shared/inbox-snapshot";
import { DEFAULT_ASK_INBOX_CONFIG, type AskInboxConfig } from "../shared/settings";
import { HISTORY_WINDOW_MS } from "../shared/types";

type ServerPaseo = PluginHandlerContext["paseo"];

const rawDiskFileSchema = z.object({
  version: z.literal(1),
  entries: z.array(z.unknown()).default([]),
});

interface DiskFile {
  version: 1;
  entries: HistoryLedgerRecord[];
}

export interface ServerHistoryStoreOptions {
  readonly filePath?: string;
  readonly serverId?: string;
  readonly hostLabel?: string;
  readonly getConfig?: () => AskInboxConfig;
  readonly now?: () => number;
  readonly diskSaveDebounceMs?: number;
  readonly maxItems?: number;
  readonly windowMs?: number;
  readonly overlayFeedback?: (record: HistoryLedgerRecord) => Promise<HistoryLedgerRecord>;
  readonly onDecisionSettled?: (record: HistoryLedgerRecord) => Promise<void>;
}

const DEFAULT_DISK_SAVE_DEBOUNCE_MS = 250;
const RETRY_DISK_SAVE_MS = 5_000;

function resolvePaseoHome(): string {
  const fromEnv = process.env.PASEO_HOME?.trim();
  return fromEnv || join(homedir(), ".paseo");
}

function defaultHistoryPath(): string {
  return join(resolvePaseoHome(), "plugin-data", "paseo-ask-inbox", "history.json");
}

export class ServerHistoryStore {
  private readonly filePath: string;
  private readonly getConfig: () => AskInboxConfig;
  private readonly now: () => number;
  private readonly diskSaveDebounceMs: number;
  private readonly maxItems: number;
  private readonly windowMs: number;
  private readonly overlayFeedback?: (record: HistoryLedgerRecord) => Promise<HistoryLedgerRecord>;
  private readonly onDecisionSettled?: (record: HistoryLedgerRecord) => Promise<void>;

  private entries: HistoryLedgerRecord[] = [];
  private serverId: string | null;
  private hostLabel: string | null;
  private loaded = false;
  private loadPromise: Promise<void> | null = null;
  private diskDirty = false;
  private diskSaveTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly mutations = new StoreMutations();
  private disposed = false;
  private writing: Promise<void> = Promise.resolve();

  constructor(options: ServerHistoryStoreOptions = {}) {
    this.filePath = options.filePath ?? defaultHistoryPath();
    this.serverId = options.serverId ?? null;
    this.hostLabel = options.hostLabel ?? null;
    this.getConfig = options.getConfig ?? (() => DEFAULT_ASK_INBOX_CONFIG);
    this.now = options.now ?? Date.now;
    this.diskSaveDebounceMs = options.diskSaveDebounceMs ?? DEFAULT_DISK_SAVE_DEBOUNCE_MS;
    this.maxItems = options.maxItems ?? HISTORY_LEDGER_MAX_ITEMS_PER_HOST;
    this.windowMs = options.windowMs ?? HISTORY_WINDOW_MS;
    this.overlayFeedback = options.overlayFeedback;
    this.onDecisionSettled = options.onDecisionSettled;
  }

  invalidateHostIdentity(): void {
    this.hostLabel = null;
  }

  private async resolveHostIdentity(
    paseo?: ServerPaseo,
  ): Promise<{ serverId: string; hostLabel: string }> {
    const stripPrefix = this.getConfig().hostLabelStripPrefix;
    if (this.serverId && this.hostLabel) {
      return { serverId: this.serverId, hostLabel: this.hostLabel };
    }
    if (paseo) {
      try {
        const listed = await paseo.hosts?.list?.();
        const self = listed?.self;
        if (self?.serverId) {
          this.serverId = self.serverId.trim();
          this.hostLabel = shortHostLabel(self.label || self.serverId, stripPrefix);
          return { serverId: this.serverId, hostLabel: this.hostLabel };
        }
      } catch {
      }
    }

    if (!this.serverId) {
      try {
        const fromFile = (await readFile(join(resolvePaseoHome(), "server-id"), "utf8")).trim();
        if (fromFile) this.serverId = fromFile;
      } catch {
      }
    }

    const serverId = this.serverId || "local";
    const hostLabel =
      this.hostLabel ||
      shortHostLabel(hostname().replace(/\.local$/i, "") || serverId || "Host", stripPrefix);
    this.hostLabel = hostLabel;
    return { serverId, hostLabel };
  }

  private async ensureLoaded(): Promise<void> {
    if (this.loaded) return;
    if (this.loadPromise) return this.loadPromise;
    this.loadPromise = (async () => {
      let rawText: string;
      try {
        rawText = await readFile(this.filePath, "utf8");
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | null)?.code;
        if (code === "ENOENT") {
          this.loaded = true;
          this.loadPromise = null;
          return;
        }
        this.loadPromise = null;
        throw error;
      }
      try {
        const parsedJson = JSON.parse(rawText) as unknown;
        const container = rawDiskFileSchema.safeParse(parsedJson);
        if (!container.success) {
          throw new Error("Malformed history state file");
        }
        const validEntries: HistoryLedgerRecord[] = [];
        let repairedOrDropped = false;
        for (const rawEntry of container.data.entries) {
          const direct = historyLedgerRecordSchema.safeParse(rawEntry);
          if (direct.success) {
            validEntries.push(direct.data);
            continue;
          }
          if (rawEntry && typeof rawEntry === "object" && !Array.isArray(rawEntry)) {
            try {
              const repaired = fitHistoryRecordWithinByteLimit(
                normalizeHistoryLedgerRecord(rawEntry as HistoryLedgerRecord),
              );
              validEntries.push(repaired);
              repairedOrDropped = true;
              continue;
            } catch {
            }
          }
          repairedOrDropped = true;
        }
        const pruned = pruneHistoryRecords(validEntries, this.now(), {
          maxItems: this.maxItems,
          windowMs: this.windowMs,
        });
        this.entries = pruned;
        if (repairedOrDropped || pruned.length !== container.data.entries.length) {
          this.markDirty();
        }
      } catch {
        await rename(this.filePath, `${this.filePath}.corrupt-${this.now()}`).catch(() => {});
      }
      this.loaded = true;
      this.loadPromise = null;
    })();
    return this.loadPromise;
  }

  private markDirty(delayMs = this.diskSaveDebounceMs): void {
    if (this.disposed) return;
    this.diskDirty = true;
    if (this.diskSaveTimer !== null) return;
    this.diskSaveTimer = setTimeout(() => {
      this.diskSaveTimer = null;
      void this.flush();
    }, delayMs);
  }

  flush(): Promise<void> {
    this.writing = this.writing.then(() => this.write());
    return this.writing;
  }

  private async write(): Promise<void> {
    if (!this.diskDirty) return;
    this.diskDirty = false;
    const payload: DiskFile = {
      version: 1,
      entries: this.entries,
    };
    const tmpPath = `${this.filePath}.tmp.${process.pid}.${this.now()}`;
    try {
      await mkdir(dirname(this.filePath), { recursive: true });
      await writeFile(tmpPath, JSON.stringify(payload), "utf8");
      await rename(tmpPath, this.filePath);
    } catch (error) {
      console.warn("Ask Inbox could not save its history and will try again:", error);
      this.markDirty(RETRY_DISK_SAVE_MS);
      await rm(tmpPath, { force: true }).catch(() => {});
    }
  }

  readonly append = this.mutations.wrap(async (record: HistoryLedgerRecord): Promise<{ ok: true }> => {
    await this.ensureLoaded();
    const existing = this.entries.find((entry) => entry.id === record.id);
    let merged: HistoryLedgerRecord = record;
    const sameOpening =
      !existing ||
      existing.kind !== "structured-question" ||
      !existing.openedAt ||
      !record.openedAt ||
      existing.openedAt === record.openedAt;
    if (existing && sameOpening) {
      const keepCardFeedback =
        (existing.decisionFeedbackVersion ?? -1) > (record.decisionFeedbackVersion ?? -1);
      const mergedQuestions = mergeQuestionFeedbackMaps(
        existing.questionFeedback,
        record.questionFeedback,
      );
      const mergedSpinOffTopic = record.spinOffTopic ?? existing.spinOffTopic;
      const mergedSpinOffDispatch = mergeSpinOffDispatch(
        existing.spinOffDispatch,
        record.spinOffDispatch,
      );
      if (keepCardFeedback || mergedQuestions || mergedSpinOffTopic || mergedSpinOffDispatch) {
        merged = {
          ...record,
          ...(existing.openedAt && !record.openedAt ? { openedAt: existing.openedAt } : {}),
          ...(keepCardFeedback
            ? {
                decisionFeedback: existing.decisionFeedback,
                decisionFeedbackVersion: existing.decisionFeedbackVersion,
              }
            : {}),
          ...(mergedQuestions ? { questionFeedback: mergedQuestions } : {}),
          ...(mergedSpinOffTopic ? { spinOffTopic: mergedSpinOffTopic } : {}),
          ...(mergedSpinOffDispatch ? { spinOffDispatch: mergedSpinOffDispatch } : {}),
        };
      }
    }
    if (this.overlayFeedback) {
      merged = await this.overlayFeedback(merged).catch(() => merged);
    }
    const bounded = fitHistoryRecordWithinByteLimit(merged);
    const next = this.entries.filter((entry) => entry.id !== bounded.id);
    next.unshift(bounded);
    this.entries = pruneHistoryRecords(next, this.now(), {
      maxItems: this.maxItems,
      windowMs: this.windowMs,
    });
    this.markDirty();
    if (this.onDecisionSettled) {
      await this.onDecisionSettled(bounded).catch(() => {});
    }
    return { ok: true };
  });

  readonly findById = this.mutations.wrap(async (entryId: string): Promise<HistoryLedgerRecord | null> => {
    await this.ensureLoaded();
    return this.entries.find((entry) => entry.id === entryId) ?? null;
  });

  readonly applyDecisionFeedback = this.mutations.wrap(async (record: DecisionFeedbackRecord): Promise<boolean> => {
    await this.ensureLoaded();
    let changed = false;
    this.entries = this.entries.map((entry) => {
      if (entry.agentId !== record.agentId) return entry;
      const entryOpenedAt =
        entry.openedAt ?? (entry.kind === "structured-question" ? entry.replyAtIso ?? undefined : undefined);
      const openingCompatible =
        entry.kind !== "structured-question" ||
        !record.openedAt ||
        !entryOpenedAt ||
        entryOpenedAt === record.openedAt;
      if (!openingCompatible) return entry;
      const matchesEntryId = Boolean(record.ledgerEntryId && entry.id === record.ledgerEntryId);
      const matchesCard = Boolean(record.cardId && entry.cardId === record.cardId);
      if (!matchesEntryId && !matchesCard) return entry;

      if (record.questionId) {
        const prevEntry = entry.questionFeedback?.[record.questionId];
        if (prevEntry && prevEntry.version > record.version) return entry;
        if (
          prevEntry &&
          prevEntry.feedback === record.feedback &&
          prevEntry.version === record.version
        ) {
          return entry;
        }
        changed = true;
        const nextQuestionFeedback = mergeQuestionFeedbackMaps(entry.questionFeedback, {
          [record.questionId]: { feedback: record.feedback, version: record.version },
        });
        return {
          ...entry,
          ...(record.openedAt && !entry.openedAt ? { openedAt: record.openedAt } : {}),
          ...(nextQuestionFeedback ? { questionFeedback: nextQuestionFeedback } : {}),
        };
      }

      if ((entry.decisionFeedbackVersion ?? -1) > record.version) return entry;
      if (
        entry.decisionFeedback === record.feedback &&
        entry.decisionFeedbackVersion === record.version
      ) {
        return entry;
      }
      changed = true;
      return {
        ...entry,
        ...(record.openedAt && !entry.openedAt ? { openedAt: record.openedAt } : {}),
        decisionFeedback: record.feedback,
        decisionFeedbackVersion: record.version,
      };
    });
    if (changed) {
      this.markDirty();
    }
    return changed;
  });

  readonly applySpinOffDispatch = this.mutations.wrap(async (
    agentId: string,
    cardId: string,
    openedAt: string,
    spinOffDispatch: AskCardSpinOffDispatch,
  ): Promise<boolean> => {
    await this.ensureLoaded();
    let changed = false;
    this.entries = this.entries.map((entry) => {
      if (
        entry.agentId !== agentId ||
        entry.kind !== "structured-question" ||
        entry.action !== "answered" ||
        entry.cardId !== cardId
      ) {
        return entry;
      }
      const entryOpenedAt = entry.openedAt ?? entry.replyAtIso ?? undefined;
      if (entryOpenedAt && entryOpenedAt !== openedAt) return entry;
      if (entry.spinOffDispatch?.status === "sent" && spinOffDispatch.status !== "sent") {
        return entry;
      }
      if (JSON.stringify(entry.spinOffDispatch ?? null) === JSON.stringify(spinOffDispatch)) {
        return entry;
      }
      changed = true;
      return { ...entry, spinOffDispatch };
    });
    if (changed) {
      this.markDirty();
    }
    return changed;
  });

  readonly removeDismissed = this.mutations.wrap(async (
    agentId: string,
    target?:
      | string
      | {
          readonly cardId?: string;
          readonly entryId?: string;
          readonly kind?: HistoryLedgerRecord["kind"];
          readonly replyAtIso?: string;
        },
  ): Promise<{ ok: true; removed: number }> => {
    await this.ensureLoaded();
    const before = this.entries.length;
    const selector = typeof target === "string" ? { cardId: target } : target;
    if (selector?.entryId) {
      this.entries = this.entries.filter(
        (entry) =>
          !(
            entry.agentId === agentId &&
            entry.action === "dismissed" &&
            entry.id === selector.entryId
          ),
      );
    } else if (selector?.cardId) {
      this.entries = this.entries.filter(
        (entry) =>
          !(
            entry.agentId === agentId &&
            entry.action === "dismissed" &&
            entry.cardId === selector.cardId
          ),
      );
    } else if (selector?.kind) {
      const idx = this.entries.findIndex(
        (entry) =>
          entry.agentId === agentId &&
          entry.action === "dismissed" &&
          entry.kind === selector.kind &&
          (!selector.replyAtIso || entry.replyAtIso === selector.replyAtIso),
      );
      if (idx >= 0) {
        this.entries = [...this.entries.slice(0, idx), ...this.entries.slice(idx + 1)];
      }
    } else {
      const idx = this.entries.findIndex(
        (entry) => entry.agentId === agentId && entry.action === "dismissed",
      );
      if (idx >= 0) {
        this.entries = [...this.entries.slice(0, idx), ...this.entries.slice(idx + 1)];
      }
    }
    const removed = before - this.entries.length;
    if (removed > 0) {
      this.markDirty();
      // Its metadata copy is already gone, so a restart now would bring the record back for good.
      await this.flush();
    }
    return { ok: true, removed };
  });

  readonly listForAgent = this.mutations.wrap(async (agentId: string): Promise<HistoryLedgerRecord[]> => {
    await this.ensureLoaded();
    return this.entries.filter((entry) => entry.agentId === agentId);
  });

  readonly getSnapshot = this.mutations.wrap(async (paseo?: ServerPaseo): Promise<HostHistorySnapshot> => {
    await this.ensureLoaded();
    const identity = await this.resolveHostIdentity(paseo);
    const before = this.entries.length;
    this.entries = pruneHistoryRecords(this.entries, this.now(), {
      maxItems: this.maxItems,
      windowMs: this.windowMs,
    });
    if (this.entries.length !== before) {
      this.markDirty();
    }
    const entries = this.overlayFeedback
      ? await Promise.all(
          this.entries.map((entry) => this.overlayFeedback!(entry).catch(() => entry)),
        )
      : this.entries.slice();
    return {
      serverId: identity.serverId,
      hostLabel: identity.hostLabel,
      generatedAtMs: this.now(),
      supportsDecisionFeedback: true,
      supportsPerQuestionFeedback: true,
      entries,
    };
  });

  async dispose(): Promise<void> {
    await this.mutations.close();
    this.disposed = true;
    if (this.diskSaveTimer !== null) {
      clearTimeout(this.diskSaveTimer);
      this.diskSaveTimer = null;
    }
    await this.writing;
    if (this.diskDirty) await this.flush();
  }
}
