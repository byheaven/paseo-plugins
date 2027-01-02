import {
  defineAgentTool,
  type AgentToolDefinition,
  type PluginHandlerContext,
} from "@getpaseo/plugin/server";
import { isHiddenHelperAgent, PARENT_AGENT_ID_LABEL_KEY } from "../shared/bot-identity";
import { hasGuardLabel } from "../shared/label-guards";
import { extractScheduleId } from "../shared/project-classifier";
import {
  SCHEDULE_OUTCOME_METADATA_KEY,
  SCHEDULE_OUTCOME_TOOL_NAME,
  SCHEDULE_RUN_LABEL_KEY,
  scheduleOutcomeInputSchema,
  type ScheduleOutcomeRecord,
} from "../shared/schedule-outcome";
import type { AskToolLaunch } from "./ask-tool";

type Paseo = PluginHandlerContext["paseo"];

export const SCHEDULE_OUTCOME_GUIDANCE_KEY = "ask-inbox.scheduleOutcomeGuidance";
const scheduleOutcomeGuidance =
  `Before your final reply in this top-level scheduled run, look up ${SCHEDULE_OUTCOME_TOOL_NAME} in your Paseo tools or on the paseo MCP server ` +
  "(if your runtime calls MCP tools through a wrapper, use that wrapper rather than invoking the bare name), load its schema as needed, and call it with " +
  'outcome "noop" (then end with NO_REPLY or empty text), "report", or "needs_human".';

export function attachScheduleOutcomeTool(
  request: AskToolLaunch,
  tool: AgentToolDefinition,
): AskToolLaunch {
  if (
    request.purpose === "history" ||
    request.background ||
    isHiddenHelperAgent(request) ||
    hasGuardLabel(request.labels, PARENT_AGENT_ID_LABEL_KEY) ||
    !extractScheduleId(request.labels)
  ) {
    return request;
  }
  if (request.capabilities?.disabledTools?.includes(tool.name)) {
    return request;
  }
  const hasTool = request.tools.some((existing) => existing.name === tool.name);
  const appendSystemPrompt = request.appendSystemPrompt ?? [];
  const alreadyGuided = appendSystemPrompt.some(
    (entry) => entry === scheduleOutcomeGuidance || entry.includes(scheduleOutcomeGuidance),
  );
  const guide = Boolean(
    request.metadata?.[SCHEDULE_OUTCOME_GUIDANCE_KEY] === 1 &&
      request.reason !== "import" &&
      request.capabilities?.tools &&
      request.capabilities.appendSystemPrompt &&
      !alreadyGuided,
  );
  if (hasTool && !guide) {
    return request;
  }
  return {
    ...request,
    ...(hasTool ? {} : { tools: [...request.tools, tool] }),
    ...(guide ? { appendSystemPrompt: [...appendSystemPrompt, scheduleOutcomeGuidance] } : {}),
  };
}

export function createScheduleOutcomeTool(
  onOutcomeRecorded?: (agentId: string, paseo: Paseo) => void,
): AgentToolDefinition {
  return defineAgentTool({
    name: SCHEDULE_OUTCOME_TOOL_NAME,
    title: "Record scheduled run outcome",
    description:
      "Record the explicit control-plane outcome of a top-level scheduled run ('noop' when nothing requires user attention, 'report' for a substantive summary, or 'needs_human' when user action is needed). Call BEFORE your final reply. When recording 'noop', end your turn with 'NO_REPLY' (or empty text)—any substantive final reply will always be surfaced to the user instead of archived.",
    input: scheduleOutcomeInputSchema,
    async execute(input, { agent, paseo }) {
      const handle = paseo.agents.ref(agent.id);
      const refreshed = await handle.refresh().catch(() => null);
      const liveAgent = refreshed?.agent;
      const fallbackLabels = (agent as { labels?: Readonly<Record<string, string>> | null }).labels;
      const scheduleRunId =
        liveAgent?.labels?.[SCHEDULE_RUN_LABEL_KEY]?.trim() ||
        fallbackLabels?.[SCHEDULE_RUN_LABEL_KEY]?.trim() ||
        "";

      if (!scheduleRunId) {
        return {
          text: "Skipped recording schedule outcome: this session is not bound to an active schedule run.",
          structuredContent: {
            recorded: false,
            reason: "missing_schedule_run",
          },
        };
      }

      const turnId = liveAgent?.activeTurn?.turnId ?? null;
      const record: ScheduleOutcomeRecord = {
        outcome: input.outcome,
        ...(input.reason ? { reason: input.reason } : {}),
        scheduleRunId,
        turnId,
        recordedAt: new Date().toISOString(),
      };

      await handle.setMetadata({
        [SCHEDULE_OUTCOME_METADATA_KEY]: record,
      });
      onOutcomeRecorded?.(agent.id, paseo);

      const guidance =
        input.outcome === "noop"
          ? "End your turn with NO_REPLY or empty text; any substantive reply text will still surface as a report."
          : "Write your final reply for the user now.";
      return {
        text: `Scheduled run outcome recorded (${input.outcome}, run=${scheduleRunId}). ${guidance}`,
        structuredContent: {
          recorded: true,
          outcome: input.outcome,
          scheduleRunId,
          turnId,
        },
      };
    },
  });
}
