import { isConnectionOrTimeoutError } from "../shared/delivery-error";

/**
 * Classifies whether a `sendAgentMessage` failure is a definite host-side rejection
 * (safe to roll back without risking duplicate delivery) vs an ambiguous transport/timeout error.
 */
export function classifySendRejection(error: unknown, agentId: string): string | null {
  if (!(error instanceof Error) || !error.message.trim() || error.cause != null) return null;
  // sendAgentMessage flattens accepted:false to Error. Only the matching RPC can also refuse it.
  if (error.name === "DaemonRpcError") {
    if (!("requestType" in error) || error.requestType !== "send_agent_message_request") return null;
  } else if (error.name !== "Error") {
    return null;
  }
  const { message } = error;
  if (/agent_request_(?:outcome_unknown|key_conflict)/.test(message)) return null;
  const recipient = /^Agent (\S+) already has /.exec(message);
  if (recipient && recipient[1] !== agentId) return null;
  return isConnectionOrTimeoutError(error) ? null : message;
}
