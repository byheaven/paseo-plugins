import { z } from "zod";

export const askCardSpinOffTopicSchema = z.object({
  title: z.string().trim().min(1).max(120).optional(),
  question: z.string().trim().min(1).max(400),
  context: z.string().trim().min(1).max(1600),
});

export type AskCardSpinOffTopic = z.output<typeof askCardSpinOffTopicSchema>;

export const askCardSpinOffDispatchSchema = z.object({
  status: z.enum(["pending", "sent", "failed"]),
  botName: z.string().max(120).optional(),
  botServerId: z.string().max(128).nullable().optional(),
  botAgentId: z.string().max(128).optional(),
  sentAt: z.string().max(64).optional(),
  error: z.string().max(600).optional(),
});

export type AskCardSpinOffDispatch = z.output<typeof askCardSpinOffDispatchSchema>;

export function spinOffDispatchRank(
  dispatch: AskCardSpinOffDispatch | null | undefined,
): number {
  if (!dispatch) return 0;
  if (dispatch.status === "sent") return 3;
  if (dispatch.status === "failed") return 2;
  return 1;
}

/** Monotonic merge for replay/reconciliation writes: never regresses a confirmed delivery. */
export function mergeSpinOffDispatch(
  existing: AskCardSpinOffDispatch | undefined,
  incoming: AskCardSpinOffDispatch | undefined,
): AskCardSpinOffDispatch | undefined {
  if (!existing) return incoming;
  if (!incoming) return existing;
  if (existing.status === "sent" && incoming.status !== "sent") return existing;
  return spinOffDispatchRank(incoming) >= spinOffDispatchRank(existing) ? incoming : existing;
}

export function formatSpinOffLabel(topic: Pick<AskCardSpinOffTopic, "title" | "question">): string {
  return (topic.title?.trim() || topic.question.trim()).replace(/\s+/g, " ");
}
