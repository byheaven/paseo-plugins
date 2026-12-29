import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { z } from "zod";
import {
  computeGoalContentHash,
  goalConfirmedBaselineSchema,
  goalHorizonSchema,
  goalStatusSchema,
  normalizeGoalPeriod,
  type GoalHorizon,
  type OverviewGoal,
  type OverviewProject,
} from "./project-overview";

export const GOAL_CONFIRM_FINGERPRINT_PREFIX = "goal-confirm:";
export const GOAL_CONFIRM_MESSAGE_ID_PREFIX = "ask-inbox:gconf:";
export const MAX_GOAL_CONFIRM_ITEMS = 32;
export const MAX_GOAL_CONFIRM_SUMMARY_CHARS = 32_000;

export const goalConfirmOperationSchema = z.enum(["review", "add"]);
export type GoalConfirmOperation = z.output<typeof goalConfirmOperationSchema>;

export const goalConfirmActionSchema = z.enum([
  "keep",
  "update",
  "restore",
  "done",
  "rollover",
  "delete",
  "ack-gone",
  "add",
  "skip",
]);
export type GoalConfirmAction = z.output<typeof goalConfirmActionSchema>;

export const goalConfirmItemInputSchema = z
  .object({
    id: z.string().trim().min(1).max(64).optional(),
    projectKey: z
      .string()
      .trim()
      .regex(/^[A-Za-z0-9._-]+$/, "projectKey must be alphanumeric/dot/underscore/dash")
      .max(64),
    projectLabel: z.string().trim().min(1).max(80).optional(),
    operation: goalConfirmOperationSchema.default("review"),
    goalId: z
      .string()
      .trim()
      .regex(/^[A-Za-z0-9._-]+$/, "goalId must be alphanumeric/dot/underscore/dash")
      .max(64)
      .optional(),
    horizon: goalHorizonSchema.optional(),
    period: z.string().trim().max(32).optional(),
    currentTitle: z.string().trim().min(1).max(240),
    currentNote: z.string().trim().max(600).optional(),
    expectedContentHash: z.string().trim().max(64).optional(),
    expectedStatus: goalStatusSchema.optional(),
    expectedConfirmHash: z.string().trim().max(64).optional(),
    proposedTitle: z.string().trim().min(1).max(240).optional(),
    proposedNote: z.string().trim().max(600).optional(),
    proposedHorizon: goalHorizonSchema.optional(),
    proposedPeriod: z.string().trim().max(32).optional(),
    rationale: z.string().trim().max(400).optional(),
    parentContext: z.string().trim().max(240).optional(),
    rolloverPeriod: z.string().trim().max(32).optional(),
  })
  .superRefine((item, ctx) => {
    if (item.operation === "review" && !item.goalId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["goalId"],
        message: "review operation requires goalId",
      });
    }
  });
export type GoalConfirmItemInput = z.output<typeof goalConfirmItemInputSchema>;

export const confirmProjectGoalsInputSchema = z.object({
  replacesCardId: z.string().trim().min(1).max(96).optional(),
  reviewLabel: z.string().trim().min(1).max(80),
  summary: z.string().trim().max(200).optional(),
  context: z.string().trim().max(2400).optional(),
  items: z.array(goalConfirmItemInputSchema).min(1).max(MAX_GOAL_CONFIRM_ITEMS),
});
export type ConfirmProjectGoalsInput = z.output<typeof confirmProjectGoalsInputSchema>;

export const goalConfirmItemSchema = z.object({
  itemId: z.string().min(1).max(64),
  projectKey: z.string().min(1).max(64),
  projectLabel: z.string().min(1).max(80),
  operation: goalConfirmOperationSchema,
  goalId: z.string().min(1).max(64).optional(),
  horizon: goalHorizonSchema.optional(),
  period: z.string().max(32).optional(),
  currentTitle: z.string().min(1).max(240),
  currentNote: z.string().max(600).optional(),
  expectedContentHash: z.string().min(1).max(64),
  expectedStatus: goalStatusSchema.optional(),
  expectedConfirmHash: z.string().max(64).optional(),
  proposedTitle: z.string().max(240).optional(),
  proposedNote: z.string().max(600).optional(),
  proposedHorizon: goalHorizonSchema.optional(),
  proposedPeriod: z.string().max(32).optional(),
  rationale: z.string().max(400).optional(),
  parentContext: z.string().max(240).optional(),
  rolloverPeriod: z.string().max(32).optional(),
});
export type GoalConfirmItem = z.output<typeof goalConfirmItemSchema>;

export const goalConfirmDecisionSchema = z.object({
  itemId: z.string().min(1).max(64),
  projectKey: z.string().min(1).max(64),
  projectLabel: z.string().max(80).optional(),
  goalId: z.string().max(64).optional(),
  action: goalConfirmActionSchema,
  title: z.string().max(240).optional(),
  note: z.string().max(600).nullable().optional(),
  horizon: goalHorizonSchema.nullable().optional(),
  period: z.string().max(32).nullable().optional(),
  expectedContentHash: z.string().max(64).optional(),
  expectedStatus: goalStatusSchema.optional(),
  expectedConfirmHash: z.string().max(64).optional(),
  userNote: z.string().max(400).optional(),
  decisionDigest: z.string().min(1).max(64),
});
export type GoalConfirmDecision = z.output<typeof goalConfirmDecisionSchema>;

export const goalConfirmLiveConflictGoalSchema = z.object({
  title: z.string(),
  note: z.string().optional(),
  horizon: goalHorizonSchema.optional(),
  period: z.string().optional(),
  status: goalStatusSchema,
  contentHash: z.string(),
  confirmedHash: z.string().optional(),
  confirmedAt: z.string().optional(),
  confirmedSource: z.string().optional(),
  archivedAt: z.string().optional(),
});
export type GoalConfirmLiveConflictGoal = z.output<typeof goalConfirmLiveConflictGoalSchema>;

export const goalConfirmPrimaryItemResultSchema = z.object({
  itemId: z.string(),
  projectKey: z.string(),
  goalId: z.string().optional(),
  status: z.enum(["applied", "skipped", "conflict", "error"]),
  action: goalConfirmActionSchema,
  decisionDigest: z.string(),
  newContentHash: z.string().optional(),
  postGoalHash: z.string().optional(),
  archived: z.boolean().optional(),
  appliedTitle: z.string().optional(),
  appliedNote: z.string().optional(),
  appliedHorizon: goalHorizonSchema.optional(),
  appliedPeriod: z.string().optional(),
  appliedSummary: z.string().optional(),
  error: z.string().optional(),
  liveGoal: goalConfirmLiveConflictGoalSchema.optional(),
  confirmedBaseline: goalConfirmedBaselineSchema.optional(),
});
export type GoalConfirmPrimaryItemResult = z.output<typeof goalConfirmPrimaryItemResultSchema>;

export function expectedGoalConfirmHash(
  item: GoalConfirmItem,
  conflict?: GoalConfirmPrimaryItemResult,
): string | undefined {
  // An absent watermark on the version being reviewed is an explicit precondition.
  return conflict?.liveGoal ? (conflict.liveGoal.confirmedHash ?? "") : item.expectedConfirmHash;
}

export function matchesGoalDecision(
  batchId: string,
  decision: GoalConfirmDecision,
  result: GoalConfirmPrimaryItemResult,
): boolean {
  const goalId = decision.action === "add"
    ? deriveDeterministicAddedGoalId(batchId, decision.itemId)
    : decision.goalId;
  return result.itemId === decision.itemId &&
    result.projectKey === decision.projectKey &&
    result.goalId === goalId &&
    result.action === decision.action &&
    result.decisionDigest === decision.decisionDigest;
}

// Only the reviewed goal belongs to the receipt. Execution items, summaries and ordering
// can keep changing independently, even in the same project.
export function goalPostHash(goal: Pick<OverviewGoal,
  "title" | "note" | "period" | "horizon" | "status" | "confirmedHash" |
  "confirmedAt" | "confirmedSource" | "archivedAt"
>): string {
  const state = JSON.stringify([
    computeGoalContentHash(goal), goal.status, goal.confirmedHash,
    goal.confirmedAt, goal.confirmedSource, goal.archivedAt,
  ]);
  return bytesToHex(sha256(new TextEncoder().encode(state)));
}

export function goalResultStillApplies(
  result: GoalConfirmPrimaryItemResult,
  projects: readonly OverviewProject[],
): boolean {
  if (result.status === "skipped") return result.action === "skip";
  if (result.status !== "applied" || !result.goalId) return false;
  const matches = projects.filter((p) => p.key === result.projectKey);
  if (matches.length > 1) return false;
  const goals = matches[0]?.goals.filter((g) => g.id === result.goalId) ?? [];
  const removed = result.action === "delete" || result.action === "ack-gone";
  if (removed && !result.archived) return goals.length === 0;
  const goal = goals[0];
  if (goals.length !== 1 || !goal) return false;
  if (result.postGoalHash && goalPostHash(goal) !== result.postGoalHash) return false;
  if (removed) return Boolean(goal.archivedAt) && goal.title === result.appliedTitle;
  return !goal.archivedAt && Boolean(result.newContentHash) &&
    result.newContentHash === computeGoalContentHash(goal) &&
    result.newContentHash === goal.confirmedHash &&
    (result.action !== "done" || goal.status === "done");
}

export const goalConfirmIntentSchema = z.object({
  version: z.number().int().positive(),
  batchId: z.string().min(1).max(160),
  state: z.enum(["pending-primary", "partial-conflict", "primary-written"]),
  dispatchedToPrimary: z.boolean().optional(),
  primaryHostId: z.string().min(1).optional(),
  postOverviewRevision: z.string().optional(),
  decisions: z.array(goalConfirmDecisionSchema).min(1).max(MAX_GOAL_CONFIRM_ITEMS),
  appliedResults: z.record(z.string(), goalConfirmPrimaryItemResultSchema),
  conflicts: z.array(goalConfirmPrimaryItemResultSchema),
  committedAt: z.string(),
  primaryWrittenAt: z.string().optional(),
});
export type GoalConfirmIntent = z.output<typeof goalConfirmIntentSchema>;

export const goalConfirmCardStatusSchema = z.enum([
  "pending",
  "settled",
  "dismissed",
  "superseded",
]);
export type GoalConfirmCardStatus = z.output<typeof goalConfirmCardStatusSchema>;

export const goalConfirmCardSchema = z.object({
  cardId: z.string().min(1).max(96),
  serverId: z.string().min(1).max(128),
  agentId: z.string().min(1).max(128),
  workspaceId: z.string().nullable(),
  agentTitle: z.string(),
  workspaceTitle: z.string().nullable(),
  provider: z.string(),
  reviewLabel: z.string().min(1).max(80),
  summary: z.string().max(200).optional(),
  context: z.string().max(2400).optional(),
  createdAt: z.string(),
  openedAt: z.number().int().nonnegative(),
  status: goalConfirmCardStatusSchema,
  replacesCardId: z.string().max(96).optional(),
  items: z.array(goalConfirmItemSchema).min(1).max(MAX_GOAL_CONFIRM_ITEMS),
  intentVersion: z.number().int().nonnegative(),
  draftDecisions: z.record(z.string(), goalConfirmDecisionSchema),
  intent: goalConfirmIntentSchema.nullable(),
  cancelledBatchIds: z.array(z.string()),
  settledAt: z.string().optional(),
  settledBatchId: z.string().optional(),
  settledResults: z.array(goalConfirmPrimaryItemResultSchema).optional(),
  settledSummaryText: z.string().optional(),
  deliveryMessageId: z.string().optional(),
});
export type GoalConfirmCard = z.output<typeof goalConfirmCardSchema>;

export const hostGoalConfirmSnapshotSchema = z.object({
  serverId: z.string(),
  hostLabel: z.string(),
  revision: z.number().int().nonnegative(),
  generatedAtMs: z.number().int().nonnegative(),
  cards: z.array(goalConfirmCardSchema),
});
export type HostGoalConfirmSnapshot = z.output<typeof hostGoalConfirmSnapshotSchema>;

export function buildGoalConfirmFingerprint(
  serverId: string,
  agentId: string,
  cardId: string,
): string {
  return `${GOAL_CONFIRM_FINGERPRINT_PREFIX}${serverId}:${agentId}:${cardId}`;
}

export function buildGoalConfirmDeliveryMessageId(cardId: string, openedAt: number): string {
  return `${GOAL_CONFIRM_MESSAGE_ID_PREFIX}${cardId}:${openedAt}`;
}

export function computeGoalConfirmDecisionDigest(input: {
  readonly itemId: string;
  readonly projectKey: string;
  readonly goalId?: string;
  readonly action: GoalConfirmAction;
  readonly title?: string;
  readonly note?: string | null;
  readonly horizon?: GoalHorizon | null;
  readonly period?: string | null;
}): string {
  const canonical = JSON.stringify({
    itemId: input.itemId,
    projectKey: input.projectKey,
    goalId: input.goalId ?? null,
    action: input.action,
    title: input.title?.replace(/[\r\n]+/g, " ").trim() ?? null,
    note:
      input.note === undefined
        ? undefined
        : input.note
          ? input.note.replace(/[\r\n]+/g, " ").trim()
          : null,
    horizon: input.horizon ?? null,
    period: normalizeGoalPeriod(input.period) ?? null,
  });
  return bytesToHex(sha256(new TextEncoder().encode(canonical))).slice(0, 16);
}

export function deriveDeterministicAddedGoalId(batchId: string, itemId: string): string {
  const hash = bytesToHex(sha256(new TextEncoder().encode(`${batchId}::${itemId}`))).slice(0, 10);
  return `g-${hash}`;
}

export function summarizeGoalConfirmCard(card: Pick<GoalConfirmCard, "reviewLabel" | "items" | "summary">): string {
  if (card.summary?.trim()) return card.summary.trim();
  return `${card.reviewLabel} · ${card.items.length} 项待逐条确认`;
}

const ACTION_RESULT_LABELS: Readonly<Record<GoalConfirmAction, string>> = {
  keep: "保持",
  update: "已改写",
  restore: "已恢复确认版",
  done: "已达成",
  rollover: "已顺延",
  delete: "已移除",
  "ack-gone": "已确认移除",
  add: "已新增",
  skip: "跳过",
};

export function goalConfirmActionResultLabel(
  action: GoalConfirmAction,
  archived?: boolean,
): string {
  if (action === "delete" && archived) return "已归档移除";
  return ACTION_RESULT_LABELS[action];
}

function clipSummaryField(text: string, maxChars: number): string {
  const clean = text.replace(/[\r\n]+/g, " ").trim();
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, Math.max(1, maxChars - 1)).trim()}…`;
}

export function formatGoalConfirmAnswerSummary(
  card: Pick<GoalConfirmCard, "reviewLabel" | "items">,
  results: readonly GoalConfirmPrimaryItemResult[],
  decisionsByItemId: Readonly<Record<string, GoalConfirmDecision>>,
): string {
  const byId = new Map(results.map((r) => [r.itemId, r]));
  const header = `已完成「${card.reviewLabel}」目标逐条确认，并已直接写回主写入机总览，项目看板已同步更新：`;
  const lines: string[] = [header];
  const perItemMaxNote = card.items.length > 12 ? 120 : 280;
  for (const item of card.items) {
    const res = byId.get(item.itemId);
    const dec = decisionsByItemId[item.itemId];
    if (!res) continue;
    const actionLabel = goalConfirmActionResultLabel(res.action, res.archived);
    const periodText = res.appliedPeriod ?? dec?.period ?? item.period ?? "";
    const titleText = clipSummaryField(
      res.appliedTitle?.trim() || dec?.title?.trim() || item.currentTitle,
      180,
    );
    const noteTail = dec?.userNote?.trim()
      ? `（备注：${clipSummaryField(dec.userNote, perItemMaxNote)}）`
      : "";
    lines.push(
      `- [${item.projectLabel}${periodText ? ` · ${periodText}` : ""}] ${titleText} → ${actionLabel}${noteTail}`,
    );
  }
  const joined = lines.join("\n");
  if (joined.length <= MAX_GOAL_CONFIRM_SUMMARY_CHARS) return joined;
  return `${joined.slice(0, MAX_GOAL_CONFIRM_SUMMARY_CHARS - 16)}\n…（其余条目已写入看板）`;
}

export interface TextDiffSegment {
  readonly kind: "same" | "del" | "ins";
  readonly text: string;
}

/** Compact character-level LCS diff for short single-line Chinese/English goal titles & notes. */
export function diffGoalText(before: string, after: string): TextDiffSegment[] {
  if (before === after) return before ? [{ kind: "same", text: before }] : [];
  const a = Array.from(before);
  const b = Array.from(after);
  if (a.length * b.length > 60_000) {
    return [
      ...(before ? [{ kind: "del" as const, text: before }] : []),
      ...(after ? [{ kind: "ins" as const, text: after }] : []),
    ];
  }
  const m = a.length;
  const n = b.length;
  const dp: Uint16Array[] = Array.from({ length: m + 1 }, () => new Uint16Array(n + 1));
  for (let i = m - 1; i >= 0; i -= 1) {
    for (let j = n - 1; j >= 0; j -= 1) {
      dp[i]![j] = a[i] === b[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
    }
  }
  const raw: TextDiffSegment[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      raw.push({ kind: "same", text: a[i]! });
      i += 1;
      j += 1;
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
      raw.push({ kind: "del", text: a[i]! });
      i += 1;
    } else {
      raw.push({ kind: "ins", text: b[j]! });
      j += 1;
    }
  }
  while (i < m) {
    raw.push({ kind: "del", text: a[i]! });
    i += 1;
  }
  while (j < n) {
    raw.push({ kind: "ins", text: b[j]! });
    j += 1;
  }
  const merged: TextDiffSegment[] = [];
  for (const seg of raw) {
    const prev = merged[merged.length - 1];
    if (prev && prev.kind === seg.kind) {
      merged[merged.length - 1] = { kind: prev.kind, text: prev.text + seg.text };
    } else {
      merged.push(seg);
    }
  }
  return merged;
}
