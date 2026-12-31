import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { StoreMutations } from "./store-mutations";
import { z } from "zod";
import {
  anchorRank,
  askCardAnchorSchema,
  cardOpenedAt,
  isNewerSettlement,
  isProvisionalSettledCard,
  parseSettledCards,
  type AskCardAnchor,
  type AskCardData,
  type SettledCardChange,
} from "../shared/ask-card";
import {
  mergeQuestionFeedbackMaps,
  type DecisionFeedbackValue,
} from "../shared/decision-feedback";
import { mergeSpinOffDispatch, type AskCardSpinOffDispatch } from "../shared/spin-off";
import type { HistoryLedgerRecord } from "../shared/history";
import { settledCardFromHistory } from "./settled-cards";

const MAX_CACHED_SESSIONS = 64;
/** Months of use in the busiest conversation. The oldest cards go first. */
const MAX_CARDS_PER_SESSION = 1_000;
const RETRY_DELAY_MS = 5_000;

const sessionFileSchema = z.object({
  version: z.literal(1),
  cards: z.array(z.unknown()),
  places: z.record(z.string(), askCardAnchorSchema.nullable()).optional(),
});

interface Session {
  readonly cards: Map<string, AskCardData>;
  /** Where cards that are still open will stand once they are settled. */
  readonly places: Map<string, AskCardAnchor | null>;
}
type Listener = (change: SettledCardChange) => void;

export interface ServerSettledCardStoreOptions {
  readonly directory?: string;
  /** Decisions kept before settled cards had a store of their own. */
  readonly readHistory: (agentId: string) => Promise<readonly HistoryLedgerRecord[]>;
  readonly overlayFeedback?: (agentId: string, card: AskCardData) => Promise<AskCardData>;
  readonly retryDelayMs?: number;
}

function defaultDirectory(): string {
  const home = process.env.PASEO_HOME?.trim() || join(homedir(), ".paseo");
  return join(home, "plugin-data", "paseo-ask-inbox", "settled-cards");
}

function newestFirst(cards: Iterable<AskCardData>): AskCardData[] {
  return [...cards].sort((a, b) => (b.answeredAt ?? "").localeCompare(a.answeredAt ?? ""));
}

function put(session: Session, card: AskCardData): AskCardData | null {
  const known = session.cards.get(card.cardId);
  const sameOpening = Boolean(known && cardOpenedAt(known) === cardOpenedAt(card));
  if (known) {
    if (sameOpening && !isProvisionalSettledCard(known) && isProvisionalSettledCard(card)) {
      return null;
    }
    if (
      sameOpening &&
      isProvisionalSettledCard(known) &&
      isProvisionalSettledCard(card) &&
      (known.deliveryRevision ?? 0) > (card.deliveryRevision ?? 0)
    ) {
      return null;
    }
    // A finalized settlement always supersedes a provisional delivery marker for the same opening.
    const finalizingProvisional =
      sameOpening && isProvisionalSettledCard(known) && !isProvisionalSettledCard(card);
    if (!finalizingProvisional && isNewerSettlement(known, card)) return null;
  }
  const { anchor: _anchor, ...rest } = card;
  // Preserve newer committed feedback when a replay/settlement write arrives with older version.
  const keepKnownFeedback =
    sameOpening &&
    (known!.decisionFeedbackVersion ?? -1) > (card.decisionFeedbackVersion ?? -1);
  const mergedQuestionFeedback = sameOpening
    ? mergeQuestionFeedbackMaps(known!.questionFeedback, card.questionFeedback)
    : card.questionFeedback;
  const mergedSpinOffTopic = card.spinOffTopic ?? (sameOpening ? known?.spinOffTopic : undefined);
  const mergedSpinOffDispatch = sameOpening
    ? mergeSpinOffDispatch(known!.spinOffDispatch, card.spinOffDispatch)
    : card.spinOffDispatch;
  // The question never moves, so a better place found earlier stays right.
  const anchor = [card.anchor, known?.anchor, session.places.get(card.cardId)].reduce((best, next) =>
    anchorRank(next) > anchorRank(best) ? next : best,
  );
  const nextBase: AskCardData = {
    ...rest,
    ...(keepKnownFeedback && known
      ? {
          decisionFeedback: known.decisionFeedback,
          decisionFeedbackVersion: known.decisionFeedbackVersion,
        }
      : {}),
    ...(mergedQuestionFeedback ? { questionFeedback: mergedQuestionFeedback } : {}),
    ...(mergedSpinOffTopic ? { spinOffTopic: mergedSpinOffTopic } : {}),
    ...(mergedSpinOffDispatch ? { spinOffDispatch: mergedSpinOffDispatch } : {}),
  };
  const next = anchor === undefined ? nextBase : { ...nextBase, anchor };
  if (known && JSON.stringify(known) === JSON.stringify(next)) return null;
  session.places.delete(card.cardId);
  session.cards.set(card.cardId, next);
  return next;
}

/** Settled question cards with their place in the conversation, one file per agent on its own host. */
export class ServerSettledCardStore {
  private readonly directory: string;
  private readonly readHistory: ServerSettledCardStoreOptions["readHistory"];
  private readonly overlayFeedback?: ServerSettledCardStoreOptions["overlayFeedback"];
  private readonly retryDelayMs: number;
  private readonly sessions = new Map<string, Promise<Session>>();
  /** Calls at work per session. Reading it from disk again meanwhile would lose their changes. */
  private readonly users = new Map<string, number>();
  private readonly writes = new Map<string, Promise<boolean>>();
  private readonly retries = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly listeners = new Map<string, Set<Listener>>();
  private readonly mutations = new StoreMutations();
  private disposed = false;

  constructor(options: ServerSettledCardStoreOptions) {
    this.directory = options.directory ?? defaultDirectory();
    this.readHistory = options.readHistory;
    this.overlayFeedback = options.overlayFeedback;
    this.retryDelayMs = options.retryDelayMs ?? RETRY_DELAY_MS;
  }

  /** Newest first. */
  readonly list = this.mutations.wrap((agentId: string): Promise<AskCardData[]> => {
    return this.use(agentId, async ({ cards }) => newestFirst(cards.values()));
  });

  /** The places found so far for cards that are still open. */
  readonly openPlaces = this.mutations.wrap((agentId: string): Promise<ReadonlyMap<string, AskCardAnchor | null>> => {
    return this.use(agentId, async ({ places }) => new Map(places));
  });

  /** Shows the cards at once. `saved` resolves to whether they are also on disk. */
  record(
    agentId: string,
    cards: readonly AskCardData[],
  ): Promise<{ readonly saved: Promise<boolean> }> {
    if (this.disposed) return Promise.resolve({ saved: Promise.resolve(false) });
    return this.mutations.run(async () => {
      const overlaid = this.overlayFeedback
        ? await Promise.all(
            cards.map((card) => this.overlayFeedback!(agentId, card).catch(() => card)),
          )
        : cards;
      return this.use(agentId, async (session) => {
        const upserts = overlaid.flatMap((card) => put(session, card) ?? []);
        if (upserts.length) this.notify(agentId, { upserts, removes: [] });
        const pending = this.writes.get(agentId);
        const unsaved = upserts.length > 0 || this.retries.has(agentId);
        return { saved: unsaved ? this.save(agentId, session) : (pending ?? Promise.resolve(true)) };
      });
    });
  }

  readonly getCard = this.mutations.wrap((agentId: string, cardId: string): Promise<AskCardData | null> => {
    return this.use(agentId, async ({ cards }) => cards.get(cardId) ?? null);
  });

  applyDecisionFeedback(
    agentId: string,
    cardId: string,
    openedAt: string | undefined,
    feedback: DecisionFeedbackValue | null,
    version: number,
    questionId?: string,
  ): Promise<boolean> {
    if (this.disposed) return Promise.resolve(false);
    return this.mutations.run(() =>
      this.use(agentId, async (session) => {
        const known = session.cards.get(cardId);
        if (!known) return false;
        if (openedAt && cardOpenedAt(known) !== openedAt) return false;
        let updated: AskCardData;
        if (questionId) {
          const prevEntry = known.questionFeedback?.[questionId];
          if (prevEntry && prevEntry.version > version) return false;
          if (prevEntry && prevEntry.feedback === feedback && prevEntry.version === version) {
            return false;
          }
          const nextQuestionFeedback = mergeQuestionFeedbackMaps(known.questionFeedback, {
            [questionId]: { feedback, version },
          });
          updated = {
            ...known,
            ...(nextQuestionFeedback ? { questionFeedback: nextQuestionFeedback } : {}),
          };
        } else {
          if ((known.decisionFeedbackVersion ?? -1) > version) return false;
          if (known.decisionFeedback === feedback && known.decisionFeedbackVersion === version) {
            return false;
          }
          updated = {
            ...known,
            decisionFeedback: feedback,
            decisionFeedbackVersion: version,
          };
        }
        session.cards.set(cardId, updated);
        this.notify(agentId, { upserts: [updated], removes: [] });
        await this.save(agentId, session);
        return true;
      }),
    );
  }

  applySpinOffDispatch(
    agentId: string,
    cardId: string,
    openedAt: string,
    spinOffDispatch: AskCardSpinOffDispatch,
  ): Promise<boolean> {
    if (this.disposed) return Promise.resolve(false);
    return this.mutations.run(() =>
      this.use(agentId, async (session) => {
        const known = session.cards.get(cardId);
        if (!known || known.status !== "answered" || cardOpenedAt(known) !== openedAt) {
          return false;
        }
        if (known.spinOffDispatch?.status === "sent" && spinOffDispatch.status !== "sent") {
          return false;
        }
        if (JSON.stringify(known.spinOffDispatch ?? null) === JSON.stringify(spinOffDispatch)) {
          return false;
        }
        const updated: AskCardData = { ...known, spinOffDispatch };
        session.cards.set(cardId, updated);
        this.notify(agentId, { upserts: [updated], removes: [] });
        await this.save(agentId, session);
        return true;
      }),
    );
  }

  /** Keeps the place found for each settled card, and for each of the `open` cards. */
  place(
    agentId: string,
    found: ReadonlyMap<string, AskCardAnchor | null>,
    open: ReadonlySet<string>,
  ): Promise<void> {
    if (this.disposed) return Promise.resolve();
    return this.mutations.run(() =>
      this.use(agentId, async (session) => {
        const { cards, places } = session;
        const upserts: AskCardData[] = [];
        let changed = false;
        for (const [cardId, anchor] of found) {
          const card = cards.get(cardId);
          const known = card ? card.anchor : places.get(cardId);
          if (anchorRank(anchor) < anchorRank(known)) continue;
          if (JSON.stringify(anchor) === JSON.stringify(known)) continue;
          if (card) {
            const placed = { ...card, anchor };
            cards.set(cardId, placed);
            upserts.push(placed);
          } else if (open.has(cardId)) {
            places.set(cardId, anchor);
            changed = true;
          }
        }
        for (const cardId of places.keys()) {
          if (!open.has(cardId)) changed = places.delete(cardId);
        }
        if (upserts.length) this.notify(agentId, { upserts, removes: [] });
        if (upserts.length || changed) await this.save(agentId, session);
      }),
    );
  }

  remove(agentId: string, cardIds: readonly string[]): Promise<void> {
    if (this.disposed) return Promise.resolve();
    return this.mutations.run(() =>
      this.use(agentId, async (session) => {
        const removes: string[] = [];
        for (const cardId of cardIds) {
          const card = session.cards.get(cardId);
          if (!card) continue;
          session.cards.delete(cardId);
          // Open again, and still asked in the same place.
          if (card.anchor !== undefined) session.places.set(cardId, card.anchor);
          removes.push(cardId);
        }
        if (!removes.length) return;
        this.notify(agentId, { upserts: [], removes });
        await this.save(agentId, session);
      }),
    );
  }

  subscribe(agentId: string, listener: Listener): () => void {
    const listeners = this.listeners.get(agentId) ?? new Set<Listener>();
    this.listeners.set(agentId, listeners.add(listener));
    return () => {
      listeners.delete(listener);
      if (!listeners.size && this.listeners.get(agentId) === listeners) {
        this.listeners.delete(agentId);
      }
    };
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    for (const timer of this.retries.values()) clearTimeout(timer);
    await this.mutations.close();
    await Promise.allSettled(this.writes.values());
    // A reopen can be waiting for its retry even though no write is in flight.
    await Promise.allSettled(
      Array.from(this.retries.keys(), (id) => this.use(id, (session) => this.save(id, session))),
    );
  }

  private notify(agentId: string, change: SettledCardChange): void {
    for (const listener of this.listeners.get(agentId) ?? []) listener(change);
  }

  private async use<T>(agentId: string, work: (session: Session) => Promise<T>): Promise<T> {
    this.users.set(agentId, (this.users.get(agentId) ?? 0) + 1);
    const loading = this.sessions.get(agentId) ?? this.read(agentId);
    // Most recently used last, so the limit drops the oldest session.
    this.sessions.delete(agentId);
    this.sessions.set(agentId, loading);
    try {
      return await work(await loading);
    } catch (error) {
      if (await loading.then(() => false, () => true)) this.sessions.delete(agentId);
      throw error;
    } finally {
      const left = this.users.get(agentId)! - 1;
      if (left) this.users.set(agentId, left);
      else this.users.delete(agentId);
      this.dropIdleSessions();
    }
  }

  private dropIdleSessions(): void {
    for (const agentId of this.sessions.keys()) {
      if (this.sessions.size <= MAX_CACHED_SESSIONS) return;
      const busy = [this.users, this.writes, this.retries, this.listeners].some((map) =>
        map.has(agentId),
      );
      if (!busy) this.sessions.delete(agentId);
    }
  }

  private async read(agentId: string): Promise<Session> {
    const session: Session = { cards: new Map(), places: new Map() };
    const path = this.path(agentId);
    const raw = await readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (raw !== null) {
      try {
        const { cards, places } = sessionFileSchema.parse(JSON.parse(raw));
        for (const card of parseSettledCards(cards)) session.cards.set(card.cardId, card);
        for (const [id, anchor] of Object.entries(places ?? {})) session.places.set(id, anchor);
      } catch (error) {
        await rename(path, `${path}.unreadable-${Date.now()}`);
        console.error("Ask Inbox set aside an unreadable settled card file", agentId, error);
      }
    }
    const history = await this.readHistory(agentId).catch(() => []);
    for (const card of parseSettledCards(history.map(settledCardFromHistory))) {
      const known = session.cards.get(card.cardId);
      if (!known || isNewerSettlement(card, known)) put(session, card);
    }
    if (this.overlayFeedback) {
      for (const [cardId, card] of Array.from(session.cards.entries())) {
        const overlaid = await this.overlayFeedback(agentId, card).catch(() => card);
        session.cards.set(cardId, overlaid);
      }
    }
    return session;
  }

  private path(agentId: string): string {
    return join(this.directory, `${agentId}.json`);
  }

  private save(agentId: string, session: Session): Promise<boolean> {
    const write = (this.writes.get(agentId) ?? Promise.resolve(true)).then(() =>
      this.write(agentId, session),
    );
    this.writes.set(agentId, write);
    void write.then(() => {
      if (this.writes.get(agentId) === write) this.writes.delete(agentId);
    });
    return write;
  }

  private async write(agentId: string, session: Session): Promise<boolean> {
    clearTimeout(this.retries.get(agentId));
    this.retries.delete(agentId);
    const path = this.path(agentId);
    const all = newestFirst(session.cards.values());
    const cards = all.slice(0, MAX_CARDS_PER_SESSION);
    for (const { cardId } of all.slice(MAX_CARDS_PER_SESSION)) session.cards.delete(cardId);
    const tmpPath = `${path}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;
    try {
      await mkdir(this.directory, { recursive: true });
      const content = { version: 1, cards, places: Object.fromEntries(session.places) };
      await writeFile(tmpPath, JSON.stringify(content), { encoding: "utf8", mode: 0o600 });
      await rename(tmpPath, path);
      return true;
    } catch (error) {
      await rm(tmpPath, { force: true }).catch(() => {});
      if (!this.disposed) {
        console.warn("Ask Inbox could not save settled cards and will try again:", agentId, error);
        const retry = setTimeout(() => void this.save(agentId, session), this.retryDelayMs);
        retry.unref();
        this.retries.set(agentId, retry);
      }
      return false;
    }
  }
}
