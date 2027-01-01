import { randomBytes } from "node:crypto";
import {
  defineAgentTool,
  type AgentToolDefinition,
  type PluginSessionOpenRequest,
} from "@getpaseo/plugin/server";
import {
  askUserAsyncInputSchema,
  normalizeAskUserQuestions,
  type AskCardData,
} from "../shared/ask-card";
import { PARENT_AGENT_ID_LABEL_KEY } from "../shared/bot-identity";
import { registerAskCard, type CardStateCallbacks } from "./card-state";
import type { AskNotifier } from "./notifier";

const askToolName = "ask_user_async";
export const CARD_GUIDANCE_KEY = "ask-inbox.cardGuidance";
export const SECRET_GUIDANCE_KEY = "ask-inbox.secretGuidance";
const cardGuidance =
  `For user decisions, look up ${askToolName} in your Paseo tools or on the paseo MCP server. If listed, load its schema as needed and call it. ` +
  "Paseo renders interactive cards even when the CLI or IDE reports no desktop UI. Fall back to text choices only if unavailable.";

// Hosts on the minimum supported SDK do not report launch capabilities.
export type AskToolLaunch = PluginSessionOpenRequest & {
  readonly capabilities?: {
    readonly tools: boolean;
    readonly appendSystemPrompt: boolean;
    readonly disabledTools: readonly string[];
  };
};

export function attachAskTool(
  request: AskToolLaunch,
  tool: AgentToolDefinition,
  extraGuidance?: string,
) {
  const { capabilities, appendSystemPrompt = [] } = request;
  const baseEligible =
    request.metadata?.[CARD_GUIDANCE_KEY] === 1 &&
    request.reason !== "import" &&
    request.purpose === "interactive" &&
    !request.background &&
    !request.labels[PARENT_AGENT_ID_LABEL_KEY] &&
    !/^(codex|omp)(-|$)/i.test(request.provider) &&
    capabilities?.tools &&
    capabilities.appendSystemPrompt &&
    !capabilities.disabledTools?.includes(tool.name);
  const fullGuidance =
    extraGuidance && request.metadata?.[SECRET_GUIDANCE_KEY] === 1
      ? `${cardGuidance} ${extraGuidance}`
      : cardGuidance;
  const alreadyPresent = appendSystemPrompt.some(
    (entry) => entry === fullGuidance || entry === cardGuidance || entry.includes(cardGuidance),
  );
  const guide = Boolean(baseEligible && !alreadyPresent);
  return {
    ...request,
    tools: [...request.tools, tool],
    ...(guide ? { appendSystemPrompt: [...appendSystemPrompt, fullGuidance] } : {}),
  };
}

function makeCardId(): string {
  return `ask-${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`;
}

export function createAskUserAsyncTool(
  notifier: AskNotifier,
  onCardRegistered?: (agentId: string, paseo: Parameters<typeof registerAskCard>[0]) => void,
  makeCallbacks?: (paseo: Parameters<typeof registerAskCard>[0]) => CardStateCallbacks,
): AgentToolDefinition {
  return defineAgentTool({
    name: askToolName,
    title: "Ask user asynchronously with interactive cards",
    description:
      "Post a non-blocking interactive question card directly below your final reply in the current chat timeline and in the unified inbox so the user can click options (or add notes) without typing. Pass questions: [{ title: '...', options?: [{ label: '...', description?: '<=400 chars', recommended?: true }] }] (use field 'title', not 'question'; options are objects, not strings). Returns immediately; write all user-facing conclusions, analysis, comparison, and links in your final reply AFTER calling this tool (Paseo folds pre-tool text into collapsed Steps), omit the card's options, option descriptions, and any copyable follow-up 'ask AI' prompt from that text, and end the final reply with '❓ 待你回复' plus one short sentence naming what the user decides. When an open or judgment question may itself be narrowly or poorly framed, include one concise reframing option inside the main direction question (distinct from solution-space step-change options; never a separate standalone question and never padded when existing choices already cover the best framing). Decide any worthy higher-leverage follow-up AI question or adjacent/upstream topic (including any Serendipity follow-up question) BEFORE calling this tool and pass it in optional spinOffTopic: { title?, question, context } with objective factual context—its question displays directly in the card footer as an unchecked-by-default toggle for async Manager coordination, while prose carries only the brief cognitive insight (never repeat a copyable 'ask AI' prompt in prose, and never call ask_user_async solely to pitch a spinOffTopic).",
    input: askUserAsyncInputSchema,
    async execute(input, { agent, paseo }) {
      const cardId = makeCardId();
      const createdAt = new Date().toISOString();
      const questions = normalizeAskUserQuestions(input.questions);
      const spinOffTopic = input.spinOffTopic
        ? {
            ...(input.spinOffTopic.title?.trim()
              ? { title: input.spinOffTopic.title.trim() }
              : {}),
            question: input.spinOffTopic.question.trim(),
            context: input.spinOffTopic.context.trim(),
          }
        : undefined;
      const cardData: AskCardData = {
        cardId,
        createdAt,
        ...(input.replacesCardId ? { replacesCardId: input.replacesCardId } : {}),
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
        ...(spinOffTopic ? { spinOffTopic } : {}),
        status: "pending",
      };

      const registered = await registerAskCard(paseo, agent.id, cardData, makeCallbacks?.(paseo));
      onCardRegistered?.(agent.id, paseo);
      await notifier.onStructuredCardPosted(agent, registered, paseo).catch(() => {});

      return {
        text: `Interactive question registered for display below your final reply after this turn (cardId: ${cardId}). Write all user-facing conclusions, analysis, comparison, and links in this final reply so Paseo keeps them expanded above the card (never before calling this tool, which Paseo folds into Steps); omit the card's options, option descriptions, and any copyable follow-up 'ask AI' question block (keep only a brief cognitive insight in prose if any—follow-up AI questions belong in spinOffTopic), and end with the line "❓ 待你回复" plus one short sentence stating what the user decides.`,
        structuredContent: {
          cardId,
          status: "pending",
          questionCount: questions.length,
        },
      };
    },
  });
}
