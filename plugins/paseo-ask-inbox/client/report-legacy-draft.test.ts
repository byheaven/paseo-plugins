import assert from "node:assert/strict";
import test from "node:test";
import { parseReportBlocks } from "../shared/report-blocks";
import type { ReportInboxItem } from "../shared/types";
import {
  readAnnotationSession,
  resetChatAnnotationStoreForTests,
} from "./chat-annotation-store";
import {
  getDraftPayload,
  resetDraftStoreForTests,
  upsertLocalDraft,
} from "./draft-store";
import {
  formatLegacyReportResidualText,
  migrateLegacyReportDraft,
} from "./report-legacy-draft";

function makeSampleReport(): ReportInboxItem {
  const replyText = [
    "# 每日汇报",
    "",
    "第一段核心结论：接口延迟下降 18%。",
    "",
    "- 第二项待跟进：补充灰度指标",
  ].join("\n");
  const blocks = parseReportBlocks(replyText);
  const askedAt = Date.parse("2026-12-18T09:00:00.000Z");
  return {
    fingerprint: "report:srv_a:agent-rep-1:1797584400000:abc",
    kind: "report",
    serverId: "srv_a",
    hostLabel: "Host A",
    agentId: "agent-rep-1",
    workspaceId: "ws-1",
    agentTitle: "每日汇报",
    workspaceTitle: null,
    provider: "codex",
    projectKey: "workflow",
    projectLabel: "Workflow",
    projectOrder: 10,
    isBot: false,
    scheduleId: "sched-1",
    askedAt,
    replyText,
    summary: "每日汇报",
    blocks,
    lastReplyAtIso: "2026-12-18T09:00:00.000Z",
  };
}

test("migrates matched legacy report block annotations into chat annotations and clears legacy draft when empty", () => {
  resetChatAnnotationStoreForTests();
  resetDraftStoreForTests();
  const report = makeSampleReport();
  const paragraphBlock = report.blocks.find((b) => b.kind === "paragraph")!;

  upsertLocalDraft({
    fingerprint: report.fingerprint,
    serverId: report.serverId,
    agentId: report.agentId,
    payload: {
      kind: "report",
      annotations: { [paragraphBlock.id]: "请附带 p95 数据" },
      generalNote: "",
      editingBlockId: null,
      displayMode: "board",
    },
    immediate: true,
    skipRemoteSync: true,
  });

  const result = migrateLegacyReportDraft(report);
  assert.equal(result.migratedCount, 1);
  assert.equal(result.residualText, "");

  const session = readAnnotationSession(report.serverId, report.agentId);
  assert.equal(session.pending.length, 1);
  assert.equal(session.pending[0]?.note, "请附带 p95 数据");
  assert.equal(getDraftPayload(report.fingerprint, "report"), null);
});

test("preserves generalNote and unmatched block annotations in legacy draft while migrating matched ones", () => {
  resetChatAnnotationStoreForTests();
  resetDraftStoreForTests();
  const report = makeSampleReport();
  const paragraphBlock = report.blocks.find((b) => b.kind === "paragraph")!;

  upsertLocalDraft({
    fingerprint: report.fingerprint,
    serverId: report.serverId,
    agentId: report.agentId,
    payload: {
      kind: "report",
      annotations: {
        [paragraphBlock.id]: "可匹配批注",
        "blk-old-missing": "旧版本段落批注",
      },
      generalNote: "整体补充说明",
      editingBlockId: null,
      displayMode: "board",
    },
    immediate: true,
    skipRemoteSync: true,
  });

  const result = migrateLegacyReportDraft(report);
  assert.equal(result.migratedCount, 1);
  assert.match(result.residualText, /旧版本段落批注/);
  assert.match(result.residualText, /整体补充说明/);

  const session = readAnnotationSession(report.serverId, report.agentId);
  assert.equal(session.pending.length, 1);
  assert.equal(session.pending[0]?.note, "可匹配批注");

  const remaining = getDraftPayload(report.fingerprint, "report");
  assert.ok(remaining);
  assert.deepEqual(remaining.annotations, { "blk-old-missing": "旧版本段落批注" });
  assert.equal(remaining.generalNote, "整体补充说明");
  assert.match(formatLegacyReportResidualText(remaining, report), /整体补充说明/);
});
