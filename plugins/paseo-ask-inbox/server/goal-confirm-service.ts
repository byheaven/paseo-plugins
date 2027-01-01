import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  defineAgentTool,
  type AgentToolDefinition,
  type PluginHandlerContext,
  type PluginSessionOpenRequest,
} from "@getpaseo/plugin/server";
import { isHiddenHelperAgent } from "../shared/bot-identity";
import {
  buildGoalConfirmDeliveryMessageId,
  computeGoalConfirmDecisionDigest,
  confirmProjectGoalsInputSchema,
  expectedGoalConfirmHash,
  formatGoalConfirmAnswerSummary,
  matchesGoalDecision,
  goalConfirmCardSchema,
  type GoalConfirmCard,
  type GoalConfirmDecision,
  type GoalConfirmItem,
  type GoalConfirmPrimaryItemResult,
  type HostGoalConfirmSnapshot,
} from "../shared/goal-confirm";
import { computeGoalContentHash, normalizeGoalPeriod } from "../shared/project-overview";

type Paseo = PluginHandlerContext["paseo"];
type SnapshotListener = (snapshot: HostGoalConfirmSnapshot) => void;

const CONFIRM_TOOL_NAME = "confirm_project_goals";
const MAX_STORED_CARDS = 200;

interface StoredCardsFile {
  readonly version: 1;
  readonly cards: Record<string, GoalConfirmCard>;
}

function resolveStorePath(paseoHome?: string): string {
  const base = paseoHome?.trim() || process.env.PASEO_HOME?.trim() || join(homedir(), ".paseo");
  return join(base, "plugin-data", "paseo-ask-inbox", "goal-confirm-cards.json");
}

function isEnoent(err: unknown): boolean {
  return Boolean(err && typeof err === "object" && (err as NodeJS.ErrnoException).code === "ENOENT");
}

async function atomicWriteJson(filePath: string, data: unknown): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    await writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    await rename(tmp, filePath);
  } catch (err) {
    await unlink(tmp).catch(() => {});
    throw err;
  }
}

function makeCardId(): string {
  return `gconf-${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`;
}

export type GoalConfirmLaunch = PluginSessionOpenRequest & {
  readonly capabilities?: {
    readonly tools: boolean;
    readonly appendSystemPrompt: boolean;
    readonly disabledTools: readonly string[];
  };
};

/**
 * Attaches `confirm_project_goals` strictly to interactive non-background sessions.
 * Never performs same-agent mutating writes during open (creation-queue safe).
 */
export function attachGoalConfirmTool(
  request: GoalConfirmLaunch,
  tool: AgentToolDefinition,
) {
  if (
    request.purpose !== "interactive" ||
    request.background ||
    isHiddenHelperAgent(request) ||
    request.capabilities?.tools === false ||
    request.capabilities?.disabledTools?.includes(tool.name)
  ) {
    return request;
  }
  if (request.tools.some((t) => t.name === tool.name)) return request;
  return {
    ...request,
    tools: [...request.tools, tool],
  };
}

function isPreSendError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? "");
  return /archived|closed|not found|does not exist|invalid|rejected|refused|blocked|permission|forbidden/i.test(
    message,
  );
}

function normalizeAndDigestDecision(dec: GoalConfirmDecision): GoalConfirmDecision {
  const period = dec.period === undefined ? undefined : dec.period === null ? null : (normalizeGoalPeriod(dec.period) ?? null);
  const digest = computeGoalConfirmDecisionDigest({
    itemId: dec.itemId,
    projectKey: dec.projectKey,
    goalId: dec.goalId,
    action: dec.action,
    title: dec.title,
    note: dec.note,
    horizon: dec.horizon,
    period,
  });
  return {
    ...dec,
    ...(period !== undefined ? { period } : {}),
    decisionDigest: digest,
  };
}

function validateDecisionsAgainstCard(
  card: GoalConfirmCard,
  decisions: readonly GoalConfirmDecision[],
): { ok: true; normalized: GoalConfirmDecision[] } | { ok: false; error: string } {
  const itemById = new Map(card.items.map((it) => [it.itemId, it]));
  const seen = new Set<string>();
  const normalized: GoalConfirmDecision[] = [];

  for (const raw of decisions) {
    const item = itemById.get(raw.itemId);
    if (!item) {
      return { ok: false, error: `确认决定包含不属于当前卡片的条目（${raw.itemId}）` };
    }
    if (seen.has(raw.itemId)) {
      return { ok: false, error: `确认决定包含重复条目（${raw.itemId}）` };
    }
    seen.add(raw.itemId);
    if (raw.projectKey !== item.projectKey) {
      return { ok: false, error: `条目（${raw.itemId}）的项目标识与卡片不匹配` };
    }
    if (item.operation === "review" && raw.goalId !== item.goalId) {
      return { ok: false, error: `条目（${raw.itemId}）的目标 ID 与卡片不匹配` };
    }
    if (item.operation === "add" && raw.action !== "add" && raw.action !== "skip") {
      return { ok: false, error: `新增条目（${raw.itemId}）仅支持新增或跳过` };
    }
    const conflict = card.intent?.conflicts.find((c) => c.itemId === raw.itemId);
    const applied = card.intent?.appliedResults[raw.itemId];
    const expected = applied
      ? card.intent?.decisions.find((d) => d.itemId === raw.itemId)?.expectedConfirmHash
      : expectedGoalConfirmHash(item, conflict);
    if (expected !== undefined && raw.expectedConfirmHash !== undefined && raw.expectedConfirmHash !== expected) {
      return { ok: false, error: "确认水印与卡片不符，请刷新后重新确认" };
    }
    normalized.push(normalizeAndDigestDecision(
      expected === undefined ? raw : { ...raw, expectedConfirmHash: expected },
    ));
  }

  if (seen.size !== itemById.size) {
    return { ok: false, error: "还有未逐条点选确认的目标" };
  }
  return { ok: true, normalized };
}

export class GoalConfirmService {
  private readonly storePath: string;
  private readonly listeners = new Set<SnapshotListener>();
  private readonly onCardPosted?: (card: GoalConfirmCard, paseo: Paseo) => void;
  private readonly getServerId?: () => string | undefined;
  private cards = new Map<string, GoalConfirmCard>();
  private loaded = false;
  private revision = 0;
  private readonly onCorruptStore?: () => void;
  private serverId = "";
  private hostLabel = "";
  private queue: Promise<unknown> = Promise.resolve();

  constructor(options?: {
    readonly paseoHome?: string;
    readonly getServerId?: () => string | undefined;
    readonly onCardPosted?: (card: GoalConfirmCard, paseo: Paseo) => void;
    readonly onCorruptStore?: () => void;
  }) {
    this.storePath = resolveStorePath(options?.paseoHome);
    this.getServerId = options?.getServerId;
    this.onCardPosted = options?.onCardPosted;
    this.onCorruptStore = options?.onCorruptStore;
  }

  private serialize<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(fn, fn);
    this.queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  /**
   * Fails closed on I/O errors or corrupt JSON so a transient read fault never turns
   * into an empty in-memory map that overwrites persisted pending cards or intents.
   */
  private async ensureLoaded(): Promise<void> {
    if (this.loaded) return;
    let raw: string;
    try {
      raw = await readFile(this.storePath, "utf8");
    } catch (err) {
      if (isEnoent(err)) {
        this.loaded = true;
        return;
      }
      throw new Error(
        `无法读取目标确认卡状态（${this.storePath}）：${err instanceof Error ? err.message : String(err)}`,
      );
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      this.onCorruptStore?.();
      throw new Error(
        `目标确认卡状态文件损坏（${this.storePath}）：${err instanceof Error ? err.message : String(err)}`,
      );
    }
    const rec = parsed as Record<string, unknown> | null;
    if (
      !rec ||
      typeof rec !== "object" ||
      rec.version !== 1 ||
      typeof rec.cards !== "object" ||
      !rec.cards ||
      Array.isArray(rec.cards)
    ) {
      this.onCorruptStore?.();
      throw new Error("目标确认卡状态文件版本或结构无效");
    }
    const next = new Map<string, GoalConfirmCard>();
    for (const [id, entry] of Object.entries(rec.cards as Record<string, unknown>)) {
      const checked = goalConfirmCardSchema.safeParse(entry);
      if (checked.success) next.set(id, checked.data);
    }
    this.cards = next;
    this.loaded = true;
  }

  private async commitCards(nextCards: Map<string, GoalConfirmCard>): Promise<void> {
    const all = Array.from(nextCards.values());
    const pending = all.filter((c) => c.status === "pending");
    const nonPending = all
      .filter((c) => c.status !== "pending")
      .sort((a, b) => (b.settledAt ?? b.createdAt).localeCompare(a.settledAt ?? a.createdAt))
      .slice(0, MAX_STORED_CARDS);
    const bounded = new Map<string, GoalConfirmCard>();
    for (const c of [...pending, ...nonPending]) bounded.set(c.cardId, c);

    // Persist to disk FIRST; only mutate in-memory state and notify after disk commit succeeds.
    await atomicWriteJson(this.storePath, {
      version: 1,
      cards: Object.fromEntries(bounded.entries()),
    } satisfies StoredCardsFile);
    this.cards = bounded;
    this.emit();
  }

  private async resolveHostIdentity(paseo: Paseo): Promise<{ serverId: string; hostLabel: string }> {
    const fromHost = this.getServerId?.()?.trim();
    if (fromHost && fromHost !== "local" && fromHost !== "unknown-host") {
      this.serverId = fromHost;
    }
    if (!this.serverId) {
      const listed = await paseo.hosts.list().catch(() => null);
      const id = listed?.self?.serverId?.trim();
      if (!id || id === "local") {
        throw new Error("主机身份暂未就绪，请稍后重试");
      }
      this.serverId = id;
      this.hostLabel = listed?.self?.label?.trim() || id;
    } else if (!this.hostLabel) {
      const listed = await paseo.hosts.list().catch(() => null);
      this.hostLabel = listed?.self?.label?.trim() || this.serverId;
    }
    return { serverId: this.serverId, hostLabel: this.hostLabel };
  }

  private buildSnapshot(): HostGoalConfirmSnapshot {
    return {
      serverId: this.serverId,
      hostLabel: this.hostLabel || this.serverId,
      revision: this.revision,
      generatedAtMs: Date.now(),
      cards: Array.from(this.cards.values()).sort((a, b) => b.openedAt - a.openedAt),
    };
  }

  private emit(): void {
    if (!this.serverId) return;
    this.revision += 1;
    const snap = this.buildSnapshot();
    for (const listener of this.listeners) {
      try {
        listener(snap);
      } catch {
        // Isolate subscriber errors.
      }
    }
  }

  subscribe(listener: SnapshotListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async getSnapshot(paseo: Paseo): Promise<HostGoalConfirmSnapshot> {
    await this.ensureLoaded();
    await this.resolveHostIdentity(paseo);
    return this.buildSnapshot();
  }

  async listPendingAgentIds(): Promise<string[]> {
    try {
      await this.ensureLoaded();
    } catch {
      return [];
    }
    const ids = new Set<string>();
    for (const card of this.cards.values()) {
      if (card.status === "pending") ids.add(card.agentId);
    }
    return Array.from(ids);
  }

  async listPendingCardsSummary(): Promise<Array<{ agentId: string; openedAt: number }>> {
    try {
      await this.ensureLoaded();
    } catch {
      return [];
    }
    const out: Array<{ agentId: string; openedAt: number }> = [];
    for (const card of this.cards.values()) {
      if (card.status === "pending") {
        out.push({ agentId: card.agentId, openedAt: card.openedAt });
      }
    }
    return out;
  }

  createTool(): AgentToolDefinition {
    return defineAgentTool({
      name: CONFIRM_TOOL_NAME,
      title: "Present item-by-item project goal confirmation card",
      description:
        "Post a dedicated interactive goal confirmation card so the user confirms each project goal one by one (no bundled keep-all). When the user submits, Paseo writes confirmed goals directly to the primary host's projects-overview.md with anti-drift watermarks, updates the Project Board immediately, and delivers a confirmation summary back to this chat. Put concise review analysis in your final reply AFTER calling this tool and do NOT append a '❓ 待你回复' marker (the card already surfaces in the Inbox and chat footer).",
      input: confirmProjectGoalsInputSchema,
      execute: async (input, { agent, paseo }) => {
        return this.serialize(async () => {
          await this.ensureLoaded();
          const { serverId } = await this.resolveHostIdentity(paseo);

          const seenItemIds = new Set<string>();
          const seenTargets = new Set<string>();
          const normalizedItems: GoalConfirmItem[] = [];

          for (let i = 0; i < input.items.length; i += 1) {
            const raw = input.items[i]!;
            const itemId = raw.id?.trim() || `item-${i + 1}`;
            if (seenItemIds.has(itemId)) {
              throw new Error(`Duplicate goal confirmation item id: ${itemId}`);
            }
            seenItemIds.add(itemId);

            if (raw.operation === "review" && raw.goalId) {
              const targetKey = `${raw.projectKey}:${raw.goalId}`;
              if (seenTargets.has(targetKey)) {
                throw new Error(`Duplicate goal target in confirmation card: ${targetKey}`);
              }
              seenTargets.add(targetKey);
            }

            const normPeriod = normalizeGoalPeriod(raw.period);
            const normProposedPeriod = normalizeGoalPeriod(raw.proposedPeriod);
            const normRolloverPeriod = normalizeGoalPeriod(raw.rolloverPeriod);
            const expectedContentHash =
              raw.expectedContentHash?.trim() ||
              computeGoalContentHash({
                title: raw.currentTitle,
                note: raw.currentNote,
                horizon: raw.horizon,
                period: normPeriod,
              });

            normalizedItems.push({
              itemId,
              projectKey: raw.projectKey,
              projectLabel: raw.projectLabel?.trim() || raw.projectKey,
              operation: raw.operation,
              ...(raw.goalId ? { goalId: raw.goalId } : {}),
              ...(raw.horizon ? { horizon: raw.horizon } : {}),
              ...(normPeriod ? { period: normPeriod } : {}),
              currentTitle: raw.currentTitle,
              ...(raw.currentNote ? { currentNote: raw.currentNote } : {}),
              expectedContentHash,
              ...(raw.expectedStatus ? { expectedStatus: raw.expectedStatus } : {}),
              ...(raw.expectedConfirmHash !== undefined ? { expectedConfirmHash: raw.expectedConfirmHash } : {}),
              ...(raw.proposedTitle ? { proposedTitle: raw.proposedTitle } : {}),
              ...(raw.proposedNote ? { proposedNote: raw.proposedNote } : {}),
              ...(raw.proposedHorizon ? { proposedHorizon: raw.proposedHorizon } : {}),
              ...(normProposedPeriod ? { proposedPeriod: normProposedPeriod } : {}),
              ...(raw.rationale ? { rationale: raw.rationale } : {}),
              ...(raw.parentContext ? { parentContext: raw.parentContext } : {}),
              ...(normRolloverPeriod ? { rolloverPeriod: normRolloverPeriod } : {}),
            });
          }

          const nextCards = new Map(this.cards);
          if (input.replacesCardId) {
            const prev = nextCards.get(input.replacesCardId);
            if (prev && prev.agentId === agent.id && prev.status === "pending") {
              if (prev.intent?.state === "primary-written" || prev.intent?.dispatchedToPrimary) {
                throw new Error(
                  `Cannot supersede card ${prev.cardId} while a Primary write is already in flight or written`,
                );
              }
              nextCards.set(prev.cardId, { ...prev, status: "superseded", intent: null });
            }
          }

          const cardId = makeCardId();
          const nowMs = Date.now();
          const createdAt = new Date(nowMs).toISOString();
          let workspaceTitle: string | null = null;
          if (agent.workspaceId) {
            const ws = await paseo.workspaces.ref(agent.workspaceId).refresh().catch(() => null);
            workspaceTitle = ws?.title ?? null;
          }

          const card: GoalConfirmCard = {
            cardId,
            serverId,
            agentId: agent.id,
            workspaceId: agent.workspaceId ?? null,
            agentTitle: agent.title?.trim() || "未命名会话",
            workspaceTitle,
            provider: agent.provider ?? "unknown",
            reviewLabel: input.reviewLabel,
            ...(input.summary ? { summary: input.summary } : {}),
            ...(input.context ? { context: input.context } : {}),
            createdAt,
            openedAt: nowMs,
            status: "pending",
            ...(input.replacesCardId ? { replacesCardId: input.replacesCardId } : {}),
            items: normalizedItems,
            intentVersion: 0,
            draftDecisions: {},
            intent: null,
            cancelledBatchIds: [],
          };

          nextCards.set(cardId, card);
          await this.commitCards(nextCards);
          this.onCardPosted?.(card, paseo);

          return {
            text: `Goal confirmation card registered (cardId: ${cardId}, ${normalizedItems.length} item(s), review: ${input.reviewLabel}). Write your concise review context in your final reply AFTER this tool call (do not add '❓ 待你回复'; the card is already live in Inbox and chat footer).`,
            structuredContent: {
              cardId,
              status: "pending",
              itemCount: normalizedItems.length,
              reviewLabel: input.reviewLabel,
            },
          };
        });
      },
    });
  }

  async saveDraft(input: {
    readonly cardId: string;
    readonly openedAt: number;
    readonly expectedIntentVersion: number;
    readonly decisions: Record<string, GoalConfirmDecision>;
  }): Promise<{ ok: boolean; card?: GoalConfirmCard; error?: string }> {
    return this.serialize(async () => {
      await this.ensureLoaded();
      const card = this.cards.get(input.cardId);
      if (!card || card.status !== "pending" || card.openedAt !== input.openedAt) {
        return { ok: false, error: "确认卡已结案或已更新" };
      }
      if (card.intent && card.intent.state !== "partial-conflict") {
        return { ok: false, card, error: "当前选择已锁定等待写回，请先取消后再修改" };
      }
      if (card.intentVersion !== input.expectedIntentVersion) {
        return { ok: false, card, error: "另一台设备刚更新了选择，已同步最新状态" };
      }
      const validIds = new Set(card.items.map((it) => it.itemId));
      const cleanDrafts: Record<string, GoalConfirmDecision> = {};
      for (const [k, d] of Object.entries(input.decisions)) {
        if (validIds.has(k) && d.itemId === k) {
          cleanDrafts[k] = normalizeAndDigestDecision(d);
        }
      }
      const next: GoalConfirmCard = {
        ...card,
        draftDecisions: cleanDrafts,
      };
      const nextCards = new Map(this.cards);
      nextCards.set(card.cardId, next);
      await this.commitCards(nextCards);
      return { ok: true, card: next };
    });
  }

  async commitIntent(input: {
    readonly cardId: string;
    readonly openedAt: number;
    readonly expectedIntentVersion: number;
    readonly decisions: readonly GoalConfirmDecision[];
  }): Promise<{ ok: boolean; card?: GoalConfirmCard; error?: string }> {
    return this.serialize(async () => {
      await this.ensureLoaded();
      const card = this.cards.get(input.cardId);
      if (!card || card.status !== "pending" || card.openedAt !== input.openedAt) {
        return { ok: false, error: "确认卡已结案或已失效" };
      }
      if (card.intent && card.intent.state !== "partial-conflict") {
        return { ok: false, card, error: "当前已有提交中的意图，请勿重复提交" };
      }
      if (card.intentVersion !== input.expectedIntentVersion) {
        return { ok: false, card, error: "另一台设备已提交或更新了确认意图，请刷新" };
      }
      const checked = validateDecisionsAgainstCard(card, input.decisions);
      if (!checked.ok) {
        return { ok: false, card, error: checked.error };
      }

      const isConflictRetry = card.intent?.state === "partial-conflict";
      // On partial-conflict retries, freeze already-applied items verbatim so client cannot alter them!
      if (isConflictRetry && card.intent) {
        for (const dec of checked.normalized) {
          const priorApplied = card.intent.appliedResults[dec.itemId];
          if (priorApplied && (priorApplied.status === "applied" || priorApplied.status === "skipped")) {
            if (priorApplied.decisionDigest !== dec.decisionDigest) {
              return {
                ok: false,
                card,
                error: `条目（${dec.itemId}）已落盘，不允许更改决定`,
              };
            }
          }
        }
      }

      const nextVersion = card.intentVersion + 1;
      const batchId = isConflictRetry
        ? card.intent!.batchId
        : `${card.cardId}:${card.openedAt}:v${nextVersion}`;

      const draftMap: Record<string, GoalConfirmDecision> = {};
      for (const d of checked.normalized) draftMap[d.itemId] = d;

      const next: GoalConfirmCard = {
        ...card,
        intentVersion: nextVersion,
        draftDecisions: draftMap,
        intent: {
          version: nextVersion,
          batchId,
          state: "pending-primary",
          primaryHostId: card.intent?.primaryHostId,
          dispatchedToPrimary: isConflictRetry ? Boolean(card.intent?.dispatchedToPrimary) : false,
          decisions: checked.normalized,
          appliedResults: isConflictRetry ? { ...card.intent!.appliedResults } : {},
          conflicts: [],
          committedAt: new Date().toISOString(),
        },
      };
      const nextCards = new Map(this.cards);
      nextCards.set(card.cardId, next);
      await this.commitCards(nextCards);
      return { ok: true, card: next };
    });
  }

  /**
   * Atomically claims Primary RPC dispatch under CAS before the client sends `confirm-batch`
   * across the network, preventing offline cancels or stale devices from racing an in-flight write.
   */
  async claimDispatch(input: {
    readonly cardId: string;
    readonly openedAt: number;
    readonly expectedIntentVersion: number;
    readonly primaryHostId?: string;
    readonly batchId: string;
  }): Promise<{ ok: boolean; card?: GoalConfirmCard; error?: string }> {
    return this.serialize(async () => {
      await this.ensureLoaded();
      const card = this.cards.get(input.cardId);
      if (!card || card.status !== "pending" || card.openedAt !== input.openedAt) {
        return { ok: false, error: "确认卡已结案或已失效" };
      }
      if (
        !card.intent ||
        card.intent.state !== "pending-primary" ||
        (card.intent.primaryHostId && card.intent.primaryHostId !== input.primaryHostId) ||
        card.intent.batchId !== input.batchId ||
        card.intentVersion !== input.expectedIntentVersion
      ) {
        return { ok: false, card, error: "确认意图状态已变更，取消重复发送" };
      }
      if (card.intent.dispatchedToPrimary && card.intent.primaryHostId === input.primaryHostId) {
        return { ok: true, card };
      }
      const next: GoalConfirmCard = {
        ...card,
        intent: {
          ...card.intent,
          dispatchedToPrimary: true,
          primaryHostId: input.primaryHostId,
        },
      };
      const nextCards = new Map(this.cards);
      nextCards.set(card.cardId, next);
      await this.commitCards(nextCards);
      return { ok: true, card: next };
    });
  }

  async cancelIntent(input: {
    readonly cardId: string;
    readonly openedAt: number;
    readonly expectedIntentVersion: number;
    readonly primaryCanceledProof?: boolean;
  }): Promise<{ ok: boolean; card?: GoalConfirmCard; error?: string }> {
    return this.serialize(async () => {
      await this.ensureLoaded();
      const card = this.cards.get(input.cardId);
      if (!card || card.status !== "pending" || card.openedAt !== input.openedAt) {
        return { ok: false, error: "确认卡已结案或已失效" };
      }
      if (!card.intent) return { ok: true, card };
      if (card.intent.state === "primary-written") {
        return { ok: false, card, error: "已写回主写入机总览，无法撤销修改" };
      }
      if (Object.keys(card.intent.appliedResults).length > 0) {
        return { ok: false, card, error: "部分条目已写回主写入机，请完成剩余冲突项确认" };
      }
      if (card.intentVersion !== input.expectedIntentVersion) {
        return { ok: false, card, error: "状态已变更，请重试" };
      }
      if (card.intent.dispatchedToPrimary && !input.primaryCanceledProof) {
        return {
          ok: false,
          card,
          error: "写回请求可能已在途，需连上主写入机确认未落盘后方可取消",
        };
      }
      const next: GoalConfirmCard = {
        ...card,
        intentVersion: card.intentVersion + 1,
        cancelledBatchIds: [...card.cancelledBatchIds, card.intent.batchId],
        intent: null,
      };
      const nextCards = new Map(this.cards);
      nextCards.set(card.cardId, next);
      await this.commitCards(nextCards);
      return { ok: true, card: next };
    });
  }

  async recordPartial(input: {
    readonly cardId: string;
    readonly openedAt: number;
    readonly expectedIntentVersion: number;
    readonly primaryHostId?: string;
    readonly batchId: string;
    readonly results: readonly GoalConfirmPrimaryItemResult[];
    readonly postOverviewRevision?: string;
  }): Promise<{ ok: boolean; card?: GoalConfirmCard; error?: string }> {
    return this.serialize(async () => {
      await this.ensureLoaded();
      const card = this.cards.get(input.cardId);
      if (!card || card.status !== "pending" || card.openedAt !== input.openedAt) {
        return { ok: false, error: "确认卡已结案" };
      }
      if (
        !card.intent ||
        (card.intent.primaryHostId && card.intent.primaryHostId !== input.primaryHostId) ||
        card.intent.batchId !== input.batchId ||
        card.intentVersion !== input.expectedIntentVersion ||
        card.intent.state !== "pending-primary"
      ) {
        return { ok: false, card, error: "确认批次版本已变更，忽略过期回报" };
      }
      const decisions = new Map(card.intent.decisions.map((d) => [d.itemId, d]));
      const appliedResults: Record<string, GoalConfirmPrimaryItemResult> = {
        ...card.intent.appliedResults,
      };
      const conflicts: GoalConfirmPrimaryItemResult[] = [];
      const seenRes = new Set<string>();
      for (const r of input.results) {
        const decision = decisions.get(r.itemId);
        if (!decision || !matchesGoalDecision(input.batchId, decision, r) || seenRes.has(r.itemId) ||
            (r.status === "skipped" && r.action !== "skip") || r.status === "error") {
          return { ok: false, card, error: `无效或重复的写回结果条目（${r.itemId}）` };
        }
        seenRes.add(r.itemId);
        if (r.status === "applied" || r.status === "skipped") {
          appliedResults[r.itemId] = r;
        } else if (r.status === "conflict") {
          conflicts.push(r);
        }
      }
      if (seenRes.size !== card.items.length || Object.keys(appliedResults).length + conflicts.length !== card.items.length) {
        return { ok: false, card, error: "写回结果不完整，拒绝推进状态" };
      }

      const nextVersion = card.intentVersion + 1;
      const next: GoalConfirmCard = {
        ...card,
        intentVersion: nextVersion,
        ...(conflicts.length === 0
          ? { deliveryMessageId: buildGoalConfirmDeliveryMessageId(card.cardId, card.openedAt) }
          : {}),
        intent: {
          ...card.intent,
          version: nextVersion,
          primaryHostId: card.intent.primaryHostId ?? input.primaryHostId,
          state: conflicts.length > 0 ? "partial-conflict" : "primary-written",
          ...(input.postOverviewRevision ? { postOverviewRevision: input.postOverviewRevision } : {}),
          appliedResults,
          conflicts,
          ...(conflicts.length === 0
            ? { primaryWrittenAt: card.intent.primaryWrittenAt ?? new Date().toISOString() }
            : {}),
        },
      };
      const nextCards = new Map(this.cards);
      nextCards.set(card.cardId, next);
      await this.commitCards(nextCards);
      return { ok: true, card: next };
    });
  }

  private async isDeliveryPresentInAgent(
    paseo: Paseo,
    card: GoalConfirmCard,
    messageId: string,
  ): Promise<"found" | "absent" | "unknown"> {
    try {
      const ref = paseo.agents.ref(card.agentId);
      // A message can move from the queue to the timeline during the probe.
      const queue = await ref.queue?.list().catch(() => null);
      if (queue?.items?.some((item) => item.id === messageId)) return "found";
      const tail = await ref.timeline.refetch({ direction: "tail", projection: "projected", limit: 128 });
      let page = tail;
      for (;;) {
        if (page.error || page.gap || page.staleCursor || page.epoch !== tail.epoch ||
            (page.agent && page.agent.id !== card.agentId) || !Array.isArray(page.entries)) {
          return "unknown";
        }
        for (const row of page.entries) {
          for (const value of [row.item, row]) {
            if (value && (("messageId" in value && value.messageId === messageId) ||
                          ("clientMessageId" in value && value.clientMessageId === messageId))) {
              return "found";
            }
          }
        }
        if (!page.hasOlder || (page.entries.length > 0 &&
            page.entries.every((row) => Date.parse(row.timestamp) < card.openedAt - 60_000))) {
          return Array.isArray(queue?.items) ? "absent" : "unknown";
        }
        const cursor = page.startCursor;
        if (!cursor) return "unknown";
        page = await ref.timeline.refetch({ direction: "before", projection: "projected", cursor, limit: 128 });
        if (page.startCursor && page.startCursor.seq >= cursor.seq) return "unknown";
      }
    } catch {
      return "unknown";
    }
  }

  async settle(
    input: {
      readonly cardId: string;
      readonly openedAt: number;
      readonly expectedIntentVersion: number;
      readonly primaryHostId?: string;
      readonly batchId: string;
      readonly results: readonly GoalConfirmPrimaryItemResult[];
      readonly formattedSummary: string;
    },
    paseo: Paseo,
  ): Promise<{
    status: "delivered" | "rejected" | "unknown" | "stale";
    card?: GoalConfirmCard;
    error?: string;
  }> {
    return this.serialize(async () => {
      await this.ensureLoaded();
      const card = this.cards.get(input.cardId);
      if (!card || card.openedAt !== input.openedAt) {
        return { status: "stale", error: "确认卡不存在或已重开" };
      }
      if (card.status === "settled") {
        return { status: card.settledBatchId === input.batchId ? "delivered" : "stale", card };
      }
      if (card.status !== "pending") {
        return { status: "stale", card, error: "确认卡已关闭或被替代" };
      }
      if (
        card.intent?.state !== "primary-written" ||
        (card.intent.primaryHostId && card.intent.primaryHostId !== input.primaryHostId) ||
        card.intent.batchId !== input.batchId ||
        card.intentVersion !== input.expectedIntentVersion
      ) {
        return { status: "stale", card, error: "批次或版本已变更，请刷新核对" };
      }

      // An arriving client may be stale. Only the previously recorded outcomes are authoritative.
      const appliedResults = card.intent.appliedResults;
      const completeResults: GoalConfirmPrimaryItemResult[] = [];
      for (const item of card.items) {
        const r = appliedResults[item.itemId];
        if (!r || (r.status !== "applied" && r.status !== "skipped")) {
          return { status: "stale", card, error: `条目（${item.itemId}）尚未完成主写入机落盘` };
        }
        completeResults.push(r);
      }

      // Always render receipt server-side from authoritative Primary results + locked decisions.
      const decMap: Record<string, GoalConfirmDecision> = {};
      for (const d of card.intent.decisions) decMap[d.itemId] = d;
      const authoritativeSummary = formatGoalConfirmAnswerSummary(card, completeResults, decMap);

      const messageId = buildGoalConfirmDeliveryMessageId(card.cardId, card.openedAt);
      const withPrimaryWritten = { ...card, deliveryMessageId: messageId };
      if (card.deliveryMessageId !== messageId) {
        const staged = new Map(this.cards);
        staged.set(card.cardId, withPrimaryWritten);
        await this.commitCards(staged);
      }

      const existingCheck = await this.isDeliveryPresentInAgent(paseo, card, messageId);
      if (existingCheck === "unknown") {
        return { status: "unknown", card: withPrimaryWritten, error: "会话队列或记录暂时不完整，已暂停发送回执" };
      }
      if (existingCheck === "found") {
        const settled: GoalConfirmCard = {
          ...withPrimaryWritten,
          status: "settled",
          settledAt: new Date().toISOString(),
          settledBatchId: input.batchId,
          settledResults: completeResults,
          settledSummaryText: authoritativeSummary,
        };
        const doneMap = new Map(this.cards);
        doneMap.set(card.cardId, settled);
        await this.commitCards(doneMap);
        return { status: "delivered", card: settled };
      }

      try {
        const ref = paseo.agents.ref(card.agentId);
        await ref.send(authoritativeSummary, {
          messageId,
          activeTurnBehavior: "queue",
        });
      } catch (err) {
        const afterCheck = await this.isDeliveryPresentInAgent(paseo, card, messageId);
        if (afterCheck === "found") {
          const settled: GoalConfirmCard = {
            ...withPrimaryWritten,
            status: "settled",
            settledAt: new Date().toISOString(),
            settledBatchId: input.batchId,
            settledResults: completeResults,
            settledSummaryText: authoritativeSummary,
          };
          const doneMap = new Map(this.cards);
          doneMap.set(card.cardId, settled);
          await this.commitCards(doneMap);
          return { status: "delivered", card: settled };
        }
        const msg = err instanceof Error ? err.message : String(err ?? "发送回执失败");
        if (isPreSendError(err) && afterCheck === "absent") {
          return { status: "rejected", card: withPrimaryWritten, error: msg };
        }
        return { status: "unknown", card: withPrimaryWritten, error: msg };
      }

      const settled: GoalConfirmCard = {
        ...withPrimaryWritten,
        status: "settled",
        settledAt: new Date().toISOString(),
        settledBatchId: input.batchId,
        settledResults: completeResults,
        settledSummaryText: authoritativeSummary,
      };
      const doneMap = new Map(this.cards);
      doneMap.set(card.cardId, settled);
      await this.commitCards(doneMap);
      return { status: "delivered", card: settled };
    });
  }

  async getStatus(
    input: { readonly cardId: string; readonly openedAt: number },
    paseo: Paseo,
  ): Promise<{
    status: "delivered" | "pending-delivery" | "pending" | "cancelled" | "unknown";
    card?: GoalConfirmCard;
  }> {
    return this.serialize(async () => {
      await this.ensureLoaded();
      const card = this.cards.get(input.cardId);
      if (!card || card.openedAt !== input.openedAt) return { status: "cancelled" };
      if (card.status === "settled") return { status: "delivered", card };
      if (card.status === "dismissed" || card.status === "superseded") {
        return { status: "cancelled", card };
      }
      if (card.intent?.state === "primary-written" && card.deliveryMessageId) {
        const probe = await this.isDeliveryPresentInAgent(
          paseo,
          card,
          card.deliveryMessageId,
        );
        if (probe === "found") {
          const decMap: Record<string, GoalConfirmDecision> = {};
          for (const d of card.intent.decisions) decMap[d.itemId] = d;
          const completeResults = Object.values(card.intent.appliedResults);
          const settled: GoalConfirmCard = {
            ...card,
            status: "settled",
            settledAt: new Date().toISOString(),
            settledBatchId: card.intent.batchId,
            settledResults: completeResults,
            settledSummaryText: formatGoalConfirmAnswerSummary(card, completeResults, decMap),
          };
          const doneMap = new Map(this.cards);
          doneMap.set(card.cardId, settled);
          await this.commitCards(doneMap);
          return { status: "delivered", card: settled };
        }
        return { status: probe === "absent" ? "pending-delivery" : "unknown", card };
      }
      return { status: "pending", card };
    });
  }

  async dismiss(input: {
    readonly cardId: string;
    readonly openedAt: number;
    readonly expectedIntentVersion?: number;
  }): Promise<{ ok: boolean; card?: GoalConfirmCard; error?: string }> {
    return this.serialize(async () => {
      await this.ensureLoaded();
      const card = this.cards.get(input.cardId);
      if (!card || card.openedAt !== input.openedAt) {
        return { ok: false, error: "确认卡不存在或已变更" };
      }
      if (
        input.expectedIntentVersion !== undefined &&
        card.intentVersion !== input.expectedIntentVersion
      ) {
        return { ok: false, card, error: "确认卡状态已变更，请刷新" };
      }
      if (card.intent?.state === "primary-written") {
        return { ok: false, card, error: "目标已写回总览，请发送回执完成结案" };
      }
      if (card.intent?.dispatchedToPrimary || Object.keys(card.intent?.appliedResults ?? {}).length > 0) {
        return { ok: false, card, error: "目标写回已在途或部分落盘，无法直接关闭" };
      }
      const next: GoalConfirmCard = { ...card, status: "dismissed", intent: null };
      const nextCards = new Map(this.cards);
      nextCards.set(card.cardId, next);
      await this.commitCards(nextCards);
      return { ok: true, card: next };
    });
  }
}
