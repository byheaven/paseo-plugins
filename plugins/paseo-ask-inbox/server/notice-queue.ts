import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";
import {
  ERROR_ACK_AT_METADATA_KEY,
  LAST_ERROR_METADATA_KEY,
  isPendingCardVisible,
  parseLastErrorMetadata,
  parseMetadataTimestampMs,
  parsePendingCardsMetadata,
} from "../shared/ask-card";
import type { HostInboxSnapshot } from "../shared/inbox-snapshot";
import { asyncQuestionTool } from "../shared/native-questions";
import { fingerprintString, summarizeQuestionTitle } from "../shared/question-parser";
import { stripQuestionNumberPrefix } from "../shared/question-prefix";
import {
  failureKindSchema,
  formatDiskBytes,
  hasActiveRecoveryMetadata,
  isRateLimitErrorItem,
  readActiveRecoveryClaim,
  recoveryClaimKey,
  type FailureKind,
} from "../shared/recovery-contract";
import { ACTIVE_WINDOW_MS, ASK_INBOX_SCREEN_ID, type PersistedInboxItem } from "../shared/types";
import type { AskNotifier } from "./notifier";
import {
  evaluateSettledFailure,
  FAILURE_CLAIM_POLL_INTERVAL_MS,
  MAX_FAILURE_CLAIM_WAIT_MS,
  MAX_FAILURE_SETTLE_WAIT_MS,
} from "./turn-failure-settle";
import type { InboxIndexer } from "./inbox-indexer";

type Paseo = PluginHandlerContext["paseo"];

const noticeSchema = z.union([
  z.object({
    kind: z.literal("structured-question"), agentId: z.string(), cardId: z.string(),
    originTurnId: z.string().nullable().optional(),
    cursor: z.object({ epoch: z.string(), seq: z.number() }).optional(),
  }),
  z.object({
    kind: z.enum(["native-question", "permission"]), agentId: z.string(), requestId: z.string(),
    notBefore: z.number().optional(), originTurnId: z.string().nullable().optional(),
  }),
  z.object({
    kind: z.enum(["text-question", "report"]), agentId: z.string(),
    replyAtMs: z.number(), digest: z.string(),
  }),
  z.object({
    kind: z.literal("error"), agentId: z.string(), turnId: z.string().nullable(), occurredAt: z.string(),
  }),
]);
export type Notice = z.output<typeof noticeSchema>;
const turnSchema = z.object({
  kind: z.literal("turn"), outcome: z.enum(["completed", "failed"]), agentId: z.string(),
  turnId: z.string().nullable(), notBefore: z.number(),
  failureKind: failureKindSchema.optional(),
  fallbackMessage: z.string().max(600).optional(),
});
const pendingSchema = z.object({
  notice: z.union([noticeSchema, turnSchema]), createdAt: z.number(),
  turnEnd: z.enum(["completed", "interrupted"]).optional(),
});
type Pending = z.output<typeof pendingSchema>;

function noticeKey(n: Pending["notice"]): string {
  switch (n.kind) {
    case "turn": return `turn:${n.agentId}`;
    case "structured-question": return `ask-card:${n.agentId}:${n.cardId}`;
    case "native-question": return `ask-native:${n.agentId}:${n.requestId}`;
    case "permission": return `ask-perm:${n.agentId}:${n.requestId}`;
    case "error": return `ask-error:${n.agentId}:${n.turnId ?? n.occurredAt}`;
    case "text-question": return `ask-text:${n.agentId}:${n.replyAtMs}:${n.digest}`;
    case "report": return `inbox-report:${n.agentId}:${n.replyAtMs}:${n.digest}`;
  }
}

function matches(n: Notice, item: PersistedInboxItem): boolean {
  if (n.agentId !== item.agentId) return false;
  switch (n.kind) {
    case "structured-question": return item.kind === n.kind && item.cardId === n.cardId;
    case "native-question":
    case "permission": return item.kind === n.kind && item.requestId === n.requestId;
    case "error": return item.kind === n.kind &&
      (n.turnId ? item.turnId === n.turnId : item.occurredAtIso === n.occurredAt);
    case "text-question":
    case "report": return item.kind === n.kind && item.askedAt === n.replyAtMs &&
      fingerprintString(item.replyText) === n.digest;
  }
}

function preview(item: PersistedInboxItem): string {
  switch (item.kind) {
    case "permission":
      return `待审批 · ${summarizeQuestionTitle(item.description || item.inputPreview || item.requestTitle)}`;
    case "report": return item.summary || "有新的定时汇报待查阅";
    case "error": {
      if (isRateLimitErrorItem(item)) {
        return `额度受限待切换 · ${summarizeQuestionTitle(item.errorMessage)}`;
      }
      const summary = item.retrySummary;
      let prefix = "执行出错";
      if (summary?.disposition === "exhausted") {
        prefix = `自动重试 ${summary.attempts}/${summary.maxAttempts} 次仍失败`;
      } else if (summary?.disposition === "low_disk") {
        prefix = "磁盘空间不足";
        if (typeof summary.diskFreeBytes === "number") prefix += `（仅剩 ${formatDiskBytes(summary.diskFreeBytes)}）`;
      } else if (summary?.disposition === "side_effect_blocked") {
        prefix = "含未落盘高风险操作，已暂停自动重试";
      }
      return `${prefix} · ${summarizeQuestionTitle(item.errorMessage)}`;
    }
    default: {
      const first = item.questions[0];
      const text = first ? stripQuestionNumberPrefix(first.title, first.number) : item.replyPromptSummary;
      const title = summarizeQuestionTitle(text || "有新问题等你确认");
      return item.questions.length > 1 ? `${item.questions.length} 题 · ${title}` : title;
    }
  }
}

// Only event identities survive reload. Never infer new notifications from old unread items.
export class NoticeQueue {
  private readonly file = join(process.env.PASEO_HOME?.trim() || join(homedir(), ".paseo"),
    "plugin-data", "paseo-ask-inbox", "pending-notices.json");
  private readonly pending = new Map<string, Pending>();
  private readonly restored = new WeakSet<Pending>();
  private readonly idleTails = new WeakMap<Pending, string>();
  private readonly attempts = new WeakMap<Pending, number>();
  private readonly fallbackMessages = new Map<string, string>();
  private readonly releasingFailureTurns = new Set<string>();
  private readonly releasedClaims = new Map<string, string>();
  private readonly sent = new Set<string>();
  private readonly sending = new Set<string>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private stopped = false;

  constructor(
    private readonly notifications: PluginServerContext["notifications"],
    private readonly index: InboxIndexer,
    private readonly notifier: AskNotifier,
  ) {
    try {
      const rows = z.array(pendingSchema).parse(JSON.parse(readFileSync(this.file, "utf8")));
      for (const row of rows) {
        if (row.notice.kind === "report") continue;
        if (Date.now() - row.createdAt >= ACTIVE_WINDOW_MS) continue;
        this.pending.set(noticeKey(row.notice), row);
        this.restored.add(row);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.warn("Could not restore pending inbox notifications");
    }
  }

  private save() {
    try {
      const temp = `${this.file}.${randomUUID()}`;
      mkdirSync(dirname(this.file), { recursive: true });
      writeFileSync(temp, JSON.stringify([...this.pending.values()]), { mode: 0o600 });
      renameSync(temp, this.file);
    } catch {
      console.warn("Pending inbox notifications are only available in memory");
    }
  }

  async enqueue(notice: Notice, paseo: Paseo) {
    if (notice.kind === "report") return;
    const key = noticeKey(notice);
    if (this.stopped || this.sent.has(key) || this.pending.has(key)) return;
    this.pending.set(key, { notice, createdAt: Date.now() });
    this.save();
    if (notice.kind === "structured-question" || "originTurnId" in notice) {
      this.index.scheduleRefresh(paseo, 30);
    } else if ("notBefore" in notice && notice.notBefore) {
      this.retry(key, paseo, notice.notBefore - Date.now());
    } else {
      await this.refresh(key, paseo);
    }
  }

  deferTurn(
    agentId: string, turnId: string | null, outcome: "completed" | "failed",
    paseo: Paseo, delay: number, fallbackMessage?: string, failureKind?: FailureKind,
  ) {
    if (this.stopped) return;
    const now = Date.now();
    const cleanedFallback = fallbackMessage?.trim().slice(0, 600) || undefined;
    const notice = {
      kind: "turn" as const,
      agentId,
      turnId,
      outcome,
      notBefore: now + delay,
      ...(failureKind ? { failureKind } : {}),
      ...(cleanedFallback ? { fallbackMessage: cleanedFallback } : {}),
    };
    const key = noticeKey(notice);
    this.remove(key);
    this.releasedClaims.delete(agentId);
    this.releasingFailureTurns.delete(agentId);
    this.pending.set(key, { notice, createdAt: now });
    if (cleanedFallback) this.fallbackMessages.set(key, cleanedFallback);
    this.save();
    this.retry(key, paseo, delay);
  }

  cancelTurn(agentId: string) {
    this.releasedClaims.delete(agentId);
    this.releasingFailureTurns.delete(agentId);
    this.remove(`turn:${agentId}`);
  }

  isSettlingFailure(agentId: string): boolean {
    if (this.releasingFailureTurns.has(agentId)) return false;
    const row = this.pending.get(`turn:${agentId}`);
    return row?.notice.kind === "turn" && row.notice.outcome === "failed";
  }

  isClaimReleased(agentId: string, claimKey: string): boolean {
    return this.releasedClaims.get(agentId) === claimKey;
  }

  private async settle(key: string, row: Pending, paseo: Paseo) {
    const { notice, createdAt } = row;
    if (notice.kind !== "turn") return;
    const { agentId, turnId } = notice;
    const live = (await paseo.agents.ref(agentId).refresh())?.agent;
    if (this.stopped || this.pending.get(key) !== row) return;
    if (!live) {
      this.retryRead(key, paseo, FAILURE_CLAIM_POLL_INTERVAL_MS);
      return;
    }
    let settledWithoutNotify = false;
    if (!live.archivedAt && (!live.lastUserMessageAt || Date.parse(live.lastUserMessageAt) <= createdAt)) {
      if (notice.outcome === "completed") {
        const result = await this.notifier.onTurnCompleted(live, turnId, paseo);
        if (result === "awaiting-reply" && Date.now() - createdAt < MAX_FAILURE_SETTLE_WAIT_MS) {
          this.retryRead(key, paseo, 500);
          return;
        }
      } else {
        const ignorePendingClaim = Date.now() - createdAt >= MAX_FAILURE_CLAIM_WAIT_MS;
        const timedOutClaim = ignorePendingClaim
          ? readActiveRecoveryClaim(
              (live.metadata as Readonly<Record<string, unknown>> | null | undefined) ?? null,
            )
          : null;
        const decision = evaluateSettledFailure({
          refreshed: live, turnId, failedAtMs: createdAt,
          fallbackMessage:
            notice.fallbackMessage || this.fallbackMessages.get(key) || live.lastError || "执行异常中断",
          initialFailureKind: notice.failureKind,
          ignorePendingClaim,
        });
        if (!decision.notify && decision.reason === "claim_pending") {
          this.retry(key, paseo, FAILURE_CLAIM_POLL_INTERVAL_MS);
          return;
        }
        if (timedOutClaim) {
          this.releasedClaims.set(agentId, recoveryClaimKey(timedOutClaim));
        }
        if (decision.notify) {
          this.releasingFailureTurns.add(agentId);
          try {
            await this.notifier.onTurnFailed(live, turnId, decision.message, paseo, {
              retrySummary: decision.retrySummary,
              failureKind: decision.failureKind,
            });
          } catch (error) {
            this.releasingFailureTurns.delete(agentId);
            throw error;
          }
        } else {
          settledWithoutNotify = true;
        }
      }
    } else if (notice.outcome === "failed") {
      settledWithoutNotify = true;
    }
    if (this.pending.get(key) === row) {
      this.remove(key);
      if (settledWithoutNotify) {
        this.index.invalidateAgent(agentId);
        this.index.scheduleRefresh(paseo, 40);
      }
    }
  }

  private async refresh(key: string, paseo: Paseo) {
    const row = this.pending.get(key);
    if (this.stopped || !row) return;
    if (Date.now() - row.createdAt >= ACTIVE_WINDOW_MS) return this.remove(key);
    if (row.notice.kind === "turn") {
      if (this.sending.has(key)) return;
      this.sending.add(key);
      try {
        await this.settle(key, row, paseo);
      } catch {
        if (this.pending.get(key) === row) this.retryRead(key, paseo, FAILURE_CLAIM_POLL_INTERVAL_MS);
      } finally {
        this.sending.delete(key);
      }
      return;
    }
    this.index.invalidateAgent(row.notice.agentId);
    try {
      await this.index.refresh(paseo);
    } catch {
      this.retryRead(key, paseo, 1_000);
    }
  }

  private retry(key: string, paseo: Paseo, delay: number) {
    const row = this.pending.get(key);
    if (this.stopped || !row || this.timers.has(key)) return;
    this.timers.set(key, setTimeout(() => {
      this.timers.delete(key);
      void this.refresh(key, paseo);
    }, Math.max(0, delay)));
  }

  private retryRead(key: string, paseo: Paseo, baseDelay = 250) {
    const row = this.pending.get(key);
    if (!row) return;
    const attempts = this.attempts.get(row) ?? 0;
    // Persistent outages fall back to the regular reconciliation and reconnect scans.
    if (attempts >= 6) return;
    this.attempts.set(row, attempts + 1);
    this.retry(key, paseo, Math.min(15_000, baseDelay * 2 ** attempts));
  }

  waitingForReply(agentId: string, requestId: string, status: string, activeTurnId?: string | null) {
    const row = this.pending.get(`ask-native:${agentId}:${requestId}`);
    const n = row?.notice;
    if (row?.turnEnd || n?.kind !== "native-question" || n.originTurnId === undefined) return false;
    return (status === "running" || status === "initializing") &&
      !(activeTurnId && n.originTurnId && n.originTurnId !== activeTurnId);
  }

  releaseTurn(agentId: string, turnId: string | null, completed: boolean) {
    let nativeReply = false;
    let changed = false;
    for (const row of this.pending.values()) {
      const n = row.notice;
      if (row.turnEnd || n.agentId !== agentId || !("originTurnId" in n)) continue;
      if (n.originTurnId && turnId && n.originTurnId !== turnId) continue;
      row.turnEnd = completed ? "completed" : "interrupted";
      if (n.kind === "native-question") nativeReply = true;
      changed = true;
    }
    if (changed) this.save();
    return nativeReply;
  }

  cancelCard(agentId: string, cardId: string) {
    this.remove(`ask-card:${agentId}:${cardId}`);
  }

  cancel(agentId: string, requestId?: string, closing = false) {
    for (const [key, { notice }] of this.pending) {
      if (notice.agentId !== agentId) continue;
      if (requestId && (!("requestId" in notice) || notice.requestId !== requestId)) continue;
      if (closing && notice.kind !== "permission") continue;
      this.remove(key);
    }
  }

  private remove(key: string) {
    this.fallbackMessages.delete(key);
    if (key.startsWith("turn:")) {
      this.releasingFailureTurns.delete(key.slice("turn:".length));
    }
    clearTimeout(this.timers.get(key));
    this.timers.delete(key);
    if (this.pending.delete(key)) this.save();
  }

  published(snapshot: HostInboxSnapshot, paseo: Paseo) {
    if (this.stopped) return;
    for (const [key, row] of this.pending) {
      if (this.sending.has(key) || this.timers.has(key)) continue;
      const { notice, createdAt } = row;
      if (notice.kind === "report") {
        this.remove(key);
        continue;
      }
      if (Date.now() - createdAt >= ACTIVE_WINDOW_MS) {
        this.remove(key);
        continue;
      }
      if ("notBefore" in notice && notice.notBefore && notice.notBefore > Date.now()) {
        this.retry(key, paseo, notice.notBefore - Date.now());
        continue;
      }
      if (notice.kind === "turn") {
        void this.refresh(key, paseo);
        continue;
      }
      let item = snapshot.items.find(candidate => matches(notice, candidate));
      if (!item && notice.kind === "error") {
        const tracked = this.index.getTrackedError(notice.agentId);
        if (tracked && matches(notice, tracked)) {
          item = tracked;
        }
      }
      if (!item) continue;
      this.sending.add(key);
      void this.send(key, row, item, paseo).catch(() => {
        this.retryRead(key, paseo, 1_000);
      }).finally(() => this.sending.delete(key));
    }
  }

  private async replyReady(row: Pending, item: PersistedInboxItem, paseo: Paseo) {
    const n = row.notice;
    if (!("originTurnId" in n) || row.turnEnd === "interrupted") return true;
    const page = await paseo.agents.ref(item.agentId).timeline.refetch({
      direction: "tail", projection: "projected", limit: 1, wholeTurns: true,
    });
    if (!page?.agent || page.error || page.gap || page.staleCursor || page.agent.archivedAt) return false;
    if (!page.entries.length && page.window.maxSeq > 0) return false;
    const live = page.agent;
    if (item.kind === "structured-question") {
      const card = parsePendingCardsMetadata(live.metadata).find(card => card.cardId === item.cardId);
      if (!card || !isPendingCardVisible(card, live.status)) return false;
    }
    const active = live.activeTurn?.turnId;
    if (active && n.originTurnId && active !== n.originTurnId) return true;
    if (!row.turnEnd && (active || live.status === "running" || live.status === "initializing")) return false;
    if (live.status === "error" || live.status === "closed") return true;
    const sameTurn = page.entries.filter(e => !n.originTurnId || !e.turnId || e.turnId === n.originTurnId);
    // A prior turn can still occupy the projected tail while this one commits.
    if (!sameTurn.length && page.entries.length) {
      return Boolean(live.lastUserMessageAt && Date.parse(live.lastUserMessageAt) > row.createdAt);
    }
    const after = n.kind === "structured-question" && n.cursor?.epoch === page.epoch
      ? n.cursor.seq : undefined;
    const tool = sameTurn.findLastIndex(({ item }) => {
      if (item.type !== "tool_call") return false;
      if (n.kind === "structured-question") return asyncQuestionTool(item) === "ask_user_async";
      return asyncQuestionTool(item) === "request_user_input_async" &&
        `permission-${item.callId}` === n.requestId;
    });
    if ((tool >= 0 || after !== undefined) && sameTurn.some((e, i) =>
      i > tool && (after === undefined || e.seqEnd > after) &&
      e.item.type === "assistant_message" && e.item.text.trim())) return true;

    // Tool-only completions and missed cancellations can both leave a stable idle tail.
    if ((!row.turnEnd && !this.restored.has(row)) || live.status !== "idle" || active) return false;
    const tail = JSON.stringify([page.epoch, page.window.maxSeq, live.updatedAt]);
    if (this.idleTails.get(row) === tail) return true;
    this.idleTails.set(row, tail);
    return false;
  }

  private async send(key: string, row: Pending, item: PersistedInboxItem, paseo: Paseo) {
    if ("originTurnId" in row.notice && !(await this.replyReady(row, item, paseo))) {
      this.retryRead(key, paseo);
      return;
    }
    if (item.kind === "permission" || item.kind === "native-question") {
      const live = (await paseo.agents.ref(item.agentId).refresh().catch(() => null))?.agent;
      const missingPending =
        live &&
        !(item.kind === "native-question" && live.status === "closed") &&
        Array.isArray(live.pendingPermissions) &&
        !live.pendingPermissions.some(p => p.id === item.requestId);
      if (live?.archivedAt || missingPending) {
        this.remove(key);
        return;
      }
    }
    const isHiddenRateLimitError = item.kind === "error" && isRateLimitErrorItem(item);
    if (isHiddenRateLimitError) {
      const live = (await paseo.agents.ref(item.agentId).refresh().catch(() => null))?.agent;
      if (live) {
        if (
          live.archivedAt ||
          live.activeTurn ||
          live.status === "running" ||
          live.status === "initializing"
        ) {
          this.remove(key);
          return;
        }
        const liveMeta =
          live.metadata && typeof live.metadata === "object" && !Array.isArray(live.metadata)
            ? (live.metadata as Readonly<Record<string, unknown>>)
            : null;
        if (hasActiveRecoveryMetadata(liveMeta)) {
          this.remove(key);
          return;
        }
        const activeClaim = readActiveRecoveryClaim(liveMeta);
        if (activeClaim && !this.isClaimReleased(item.agentId, recoveryClaimKey(activeClaim))) {
          this.remove(key);
          return;
        }
        const stored = parseLastErrorMetadata(liveMeta?.[LAST_ERROR_METADATA_KEY]);
        if (stored?.notifiedDirectly) {
          this.remove(key);
          return;
        }
        const ackMs = parseMetadataTimestampMs(liveMeta?.[ERROR_ACK_AT_METADATA_KEY]);
        if (ackMs > 0 && item.askedAt > 0 && ackMs >= item.askedAt) {
          this.remove(key);
          return;
        }
      }
    }
    const stillPresent =
      Boolean(this.index.peekSnapshot()?.items.some(i => i.fingerprint === item.fingerprint)) ||
      (item.kind === "error" && this.index.getTrackedError(item.agentId)?.fingerprint === item.fingerprint);
    if (this.stopped || this.pending.get(key) !== row || !stillPresent) return;

    let open:
      | { type: "agent"; agentId: string }
      | { type: "screen"; screenId: string; params: Record<string, string> };
    let data: Record<string, string>;
    if (isHiddenRateLimitError) {
      // Rate-limit stops stay out of Inbox screens, so tapping the push jumps directly to the conversation.
      open = { type: "agent", agentId: item.agentId };
      data = {
        openTarget: "agent",
        serverId: item.serverId,
        agentId: item.agentId,
      };
    } else {
      const target = {
        serverId: item.serverId, agentId: item.agentId, fingerprint: item.fingerprint,
        ...(item.kind === "structured-question" ? { cardId: item.cardId } : {}),
        notice: "1", view: "pending", focusAt: String(Date.now()),
      };
      open = { type: "screen", screenId: ASK_INBOX_SCREEN_ID, params: target };
      if (Buffer.byteLength(JSON.stringify(open)) > 1024) {
        target.fingerprint = `hash:${fingerprintString(item.fingerprint)}`;
      }
      data = target;
    }
    const result = await this.notifications.send({
      key: key.length <= 128 ? key : `${key.slice(0, 110)}:${fingerprintString(key)}`,
      title: item.agentTitle || "收件箱",
      body: preview(item),
      open,
      data,
    });
    if (this.stopped || this.pending.get(key) !== row) return;
    // Newer hosts can also suppress delivery while the destination is focused.
    if (result.status !== "rate_limited") {
      this.sent.add(key);
      if (this.sent.size > 400) this.sent.delete(this.sent.values().next().value!);
      this.remove(key);
    } else {
      this.retry(key, paseo, 6_000);
    }
  }

  dispose() {
    this.stopped = true;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }
}
