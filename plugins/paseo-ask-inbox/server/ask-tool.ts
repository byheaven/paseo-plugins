import { randomBytes } from "node:crypto";
import {
  defineAgentTool,
  type AgentToolDefinition,
} from "@getpaseo/plugin/server";
import {
  askUserAsyncInputSchema,
  normalizeAskUserQuestions,
  type AskCardData,
} from "../shared/ask-card";
import { registerAskCard, type CardStateCallbacks } from "./card-state";
import type { AskNotifier } from "./notifier";

function makeCardId(): string {
  return `ask-${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`;
}

export function createAskUserAsyncTool(
  notifier: AskNotifier,
  onCardRegistered?: (agentId: string, paseo: Parameters<typeof registerAskCard>[0]) => void,
  makeCallbacks?: (paseo: Parameters<typeof registerAskCard>[0]) => CardStateCallbacks,
): AgentToolDefinition {
  return defineAgentTool({
    name: "ask_user_async",
    title: "Ask user asynchronously with interactive cards",
    description:
      "Post a non-blocking interactive question card directly below your final reply in the current chat timeline and in the unified inbox so the user can click options (or add notes) without typing. Returns immediately; write all user-facing conclusions, analysis, comparison, and links in your final reply AFTER calling this tool (Paseo folds pre-tool text into collapsed Steps), omit the card's options and option descriptions from that text, and end the final reply with '❓ 待你回复' plus one short sentence naming what the user decides.",
    input: askUserAsyncInputSchema,
    async execute(input, { agent, paseo }) {
      const cardId = makeCardId();
      const createdAt = new Date().toISOString();
      const questions = normalizeAskUserQuestions(input.questions);
      const cardData: AskCardData = {
        cardId,
        createdAt,
        ...(input.context?.trim() ? { context: input.context.trim() } : {}),
        ...(input.summary?.trim() ? { summary: input.summary.trim() } : {}),
        questions: questions.map((q, index) => ({
          id: q.id,
          number: q.number ?? index + 1,
          title: q.title,
          options: q.options,
          multiSelect: q.multiSelect,
          allowCustom: q.allowCustom,
        })),
        status: "pending",
      };

      await registerAskCard(paseo, agent.id, cardData, makeCallbacks?.(paseo));
      onCardRegistered?.(agent.id, paseo);
      await notifier.onStructuredCardPosted(agent, cardData).catch(() => {});

      return {
        text: `Interactive question registered for display below your final reply after this turn (cardId: ${cardId}). Write all user-facing conclusions, analysis, comparison, and links in this final reply so Paseo keeps them expanded above the card (never before calling this tool, which Paseo folds into Steps); omit the card's options and option descriptions, and end with the line "❓ 待你回复" plus one short sentence stating what the user decides.`,
        structuredContent: {
          cardId,
          status: "pending",
          questionCount: questions.length,
        },
      };
    },
  });
}
