import { join } from "node:path";
import { residentBot } from "../shared/bot-identity";
import { blockingAgentReason, hasRetentionLabel, type ArchiveAgent } from "./archive-agent";
import { resolvePaseoHome } from "./markdown-writer";

function isSettledOrphan(agent: ArchiveAgent, optOut: string): boolean {
  return !agent.archivedAt && !agent.internal && !agent.lastError && agent.attentionReason !== "error" &&
    !agent.pinnedAt && !residentBot(agent) && !blockingAgentReason(agent) &&
    !hasRetentionLabel(Object.keys(agent.labels ?? {}), optOut);
}

// The archive hook fires for reconciliation too. The SDK archive list omits
// both the saved checkout reference and the archive stamp used for restore.
// Only read local host evidence. Never infer success from plugin metadata,
// directory existence or absence from the active list.
export function confirmedParentArchive(
  agent: ArchiveAgent, optOut: string, paseoHome?: string,
): string | null {
  if (!agent.workspaceId) return null;
  try {
    const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
    const db = new DatabaseSync(join(resolvePaseoHome(paseoHome), "paseo.db"), { readOnly: true });
    try {
      const row = db.prepare(`
        SELECT w.archived_at, w.record_json AS workspace, a.record_json AS member
        FROM workspaces w JOIN agents a ON a.workspace_id = w.workspace_id
        WHERE w.workspace_id = ? AND w.archived_at IS NOT NULL AND a.id = ?
          AND a.archived_at IS NULL AND a.last_status IN ('closed', 'idle')
          AND (json_type(w.record_json, '$.head') = 'text' OR EXISTS (
            SELECT 1 FROM agents p WHERE p.workspace_id = w.workspace_id AND p.archived_at = w.archived_at
          ))
          AND EXISTS (SELECT 1 FROM timeline_scopes s WHERE s.agent_id = a.id
                      AND s.subagent_id IS NULL AND s.active_count > 0)
          AND NOT EXISTS (SELECT 1 FROM agent_message_queue_items WHERE recipient_id = a.id)
          AND NOT EXISTS (SELECT 1 FROM agents c WHERE c.archived_at IS NULL
                          AND json_extract(c.record_json, '$.labels."paseo.parent-agent-id"') = a.id)
      `).get(agent.workspaceId, agent.id);
      if (!row || typeof row.workspace !== "string" || typeof row.member !== "string" ||
          typeof row.archived_at !== "string" || !Number.isFinite(Date.parse(row.archived_at))) return null;
      const ws = JSON.parse(row.workspace);
      if (ws.workspaceId !== agent.workspaceId || ws.archivedAt !== row.archived_at ||
          ws.archiveReason != null || ws.archivedReason != null || ws.pinnedAt || !ws.cwd || ws.cwd !== agent.cwd ||
          hasRetentionLabel(ws.labels ?? [], optOut) || residentBot({ metadata: ws.metadata })) return null;
      // On worktrees only the normal archive path captures HEAD. A missing
      // directory clears it. Local archives use the exact shared restore stamp.
      if (ws.kind === "worktree") {
        if (typeof ws.head !== "string" || !(
          (ws.branch && ws.head === "refs/heads/" + ws.branch) || /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(ws.head)
        )) return null;
      } else if ((ws.kind !== "directory" && ws.kind !== "local_checkout") || ws.head != null ||
          ws.isPaseoOwnedDirectory || !ws.projectId) {
        return null;
      }
      const stored = JSON.parse(row.member);
      if (stored.id !== agent.id || stored.workspaceId !== agent.workspaceId || stored.cwd !== ws.cwd ||
          stored.resumeOnStartup || stored.updatedAt !== agent.updatedAt ||
          !(Date.parse(stored.createdAt) <= Date.parse(row.archived_at)) ||
          (stored.lastUserMessageAt && !(Date.parse(stored.lastUserMessageAt) <= Date.parse(row.archived_at))) ||
          !isSettledOrphan({ ...stored, status: stored.lastStatus }, optOut)) return null;
      return row.archived_at;
    } finally {
      db.close();
    }
  } catch {
    return null;
  }
}
