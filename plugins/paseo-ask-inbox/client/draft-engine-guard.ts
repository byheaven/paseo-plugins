import { z } from "zod";

/** What a composer will start an agent with. */
export interface DraftEngine {
  readonly provider: string;
  readonly model: string | null;
  readonly mode: string | null;
  readonly thinking: string | null;
}

const engineSchema = z.object({
  provider: z.string().min(1),
  model: z.string().nullable(),
  mode: z.string().nullable(),
  thinking: z.string().nullable(),
});

const loanSchema = z.object({
  own: engineSchema,
  bot: engineSchema,
  repaid: z.boolean(),
});

/** `own` is the user's default from before a Bot draft; `bot` is what that draft last held. */
type EngineLoan = z.output<typeof loanSchema>;

export interface DraftEngineStorage {
  read(): string | null;
  write(raw: string): void;
}

/** An untouched open draft follows Paseo's default at once, so a later match is the user's pick. */
const FOLLOW_WINDOW_MS = 2_000;

export function sameEngine(a: DraftEngine | null, b: DraftEngine | null): boolean {
  return (
    a?.provider === b?.provider &&
    a?.model === b?.model &&
    a?.mode === b?.mode &&
    a?.thinking === b?.thinking
  );
}

/**
 * Paseo has one app-wide default engine: whatever a composer held last. Preselecting a Bot's engine
 * would make it the default for every ordinary session, so this remembers the user's own and hands
 * it back to the next ordinary draft.
 */
export class DraftEngineGuard {
  private changedAtMs = 0;

  constructor(
    private readonly storage: DraftEngineStorage,
    private readonly now: () => number = Date.now,
  ) {}

  private read(): EngineLoan | null {
    try {
      return loanSchema.nullable().catch(null).parse(JSON.parse(this.storage.read() ?? "null"));
    } catch {
      return null;
    }
  }

  private write(loan: EngineLoan): void {
    this.storage.write(JSON.stringify(loan));
  }

  /** Call before a Bot draft replaces `current`. */
  borrow(current: DraftEngine | null, bot: DraftEngine): void {
    const loan = this.read();
    const own = loan && !loan.repaid ? loan.own : current;
    if (!own) return;
    this.changedAtMs = this.now();
    this.write({ own, bot, repaid: false });
  }

  /** Call whenever a Bot draft renders: tracks engine changes only while a loan is still active. */
  keep(bot: DraftEngine): void {
    const loan = this.read();
    if (!loan || loan.repaid) return;
    if (!sameEngine(loan.bot, bot)) {
      this.changedAtMs = this.now();
      this.write({ ...loan, bot });
    }
  }

  /** True while Paseo has only hydrated the borrowed Bot provider and not yet its model. */
  isWaitingForModel(current: DraftEngine): boolean {
    const loan = this.read();
    if (!loan || loan.repaid) return false;
    return current.provider === loan.bot.provider && loan.bot.model !== null && current.model === null;
  }

  /** The engine an ordinary draft should switch back to, or null to leave it alone. */
  repay(current: DraftEngine, fresh: boolean): DraftEngine | null {
    const loan = this.read();
    if (!loan || loan.repaid) return null;
    const sameProvider = current.provider === loan.bot.provider;
    // Wait for two-phase hydration (provider arrives before model) rather than burning the latch early.
    if (sameProvider && loan.bot.model !== null && current.model === null) return null;
    const follows = fresh || this.now() - this.changedAtMs < FOLLOW_WINDOW_MS;
    const modelMatches = loan.bot.model === null || current.model === loan.bot.model;
    const borrowed = follows && sameProvider && modelMatches;
    const userChangedEngine = !fresh && !borrowed && !sameEngine(loan.own, current);
    if (fresh || borrowed || userChangedEngine) {
      this.write({ ...loan, repaid: true });
    }
    return borrowed && !sameEngine(loan.own, current) ? loan.own : null;
  }
}
