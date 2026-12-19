import type { PluginCommandCapabilities } from "@getpaseo/plugin/client";
import { buildStableMessageId, newDesignPrompt } from "../shared/prompts";
import { sendQueuedToAgent } from "./layout-helper";

type Paseo = PluginCommandCapabilities["paseo"];

/**
 * Sets the workspace up for the canvas and asks the agent for a design. The design tools attach
 * when a session opens, so an agent that started before the workspace used the canvas is reloaded
 * first to get them. Uses queued delivery so an active turn is never interrupted.
 */
export async function startDesign(input: {
  paseo: Paseo;
  initCanvas: () => Promise<{ created: boolean; storagePath?: string }>;
  agentId: string;
  brief: string;
}): Promise<void> {
  const { created, storagePath } = await input.initCanvas();
  const agent = input.paseo.agents.ref(input.agentId);
  if (created) await agent.reload();
  const prompt = newDesignPrompt(input.brief, undefined, storagePath);
  const messageId = buildStableMessageId("new-design", input.agentId.slice(0, 16), [input.brief.trim()]);
  await sendQueuedToAgent(input.paseo, input.agentId, prompt, messageId);
}
