import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ERROR_RETRY_METADATA_KEY, classifyErrorForRetry } from "../shared/error-retry";
import { ErrorRetryCoordinator } from "./error-retry";
import type { FailureReporter } from "./failure-reporter";

const NOW = Date.parse("2026-12-14T12:00:00Z");

describe("ErrorRetryCoordinator & Antigravity 404 entity-loss retry", () => {
  test("classifies Antigravity trailing ⚠ NOT_FOUND (code 404) warning as retryable without matching quoted prose", () => {
    const trailing = classifyErrorForRetry({
      outcome: { kind: "completed" },
      provider: "better-paseo-antigravity",
      errorMessages: [],
      noticeMessages: [],
      closingAssistantText: "Step 1 done.\n⚠ NOT_FOUND (code 404): Requested entity was not found.\n",
      hasAssistantText: true,
      hasToolResults: true,
      nowMs: NOW,
    });
    expect(trailing.retryable).toBe(true);
    expect(trailing.category).toBe("upstream_transient");

    const standalone = classifyErrorForRetry({
      outcome: { kind: "completed" },
      provider: "better-paseo-antigravity",
      errorMessages: [],
      noticeMessages: [],
      closingAssistantText: "⚠ NOT_FOUND (code 404): Requested entity was not found.",
      hasAssistantText: true,
      hasToolResults: false,
      nowMs: NOW,
    });
    expect(standalone.retryable).toBe(true);

    const failedForm = classifyErrorForRetry({
      outcome: { kind: "failed", error: { message: "NOT_FOUND (code 404): Requested entity was not found." } },
      provider: "better-paseo-antigravity",
      errorMessages: [],
      noticeMessages: [],
      hasAssistantText: false,
      hasToolResults: false,
      nowMs: NOW,
    });
    expect(failedForm.retryable).toBe(true);
    expect(failedForm.category).toBe("upstream_transient");

    // Must NOT trigger when merely discussed in prose or quoted in markdown
    const discussedInProse = classifyErrorForRetry({
      outcome: { kind: "completed" },
      provider: "better-paseo-antigravity",
      errorMessages: [],
      noticeMessages: [],
      closingAssistantText: "刚才那个 `⚠ NOT_FOUND (code 404): Requested entity was not found.` 我查了日志，已解释完毕。",
      hasAssistantText: true,
      hasToolResults: true,
      nowMs: NOW,
    });
    expect(discussedInProse.retryable).toBe(false);

    const quotedLine = classifyErrorForRetry({
      outcome: { kind: "completed" },
      provider: "better-paseo-antigravity",
      errorMessages: [],
      noticeMessages: [],
      closingAssistantText: "> ⚠ NOT_FOUND (code 404): Requested entity was not found.",
      hasAssistantText: true,
      hasToolResults: false,
      nowMs: NOW,
    });
    expect(quotedLine.retryable).toBe(false);

    // Non-Antigravity HTTP 404 stays non-retryable
    const claude404 = classifyErrorForRetry({
      outcome: { kind: "failed", error: { message: "API error 404: model_not_found" } },
      provider: "claude",
      errorMessages: [],
      noticeMessages: [],
      hasAssistantText: false,
      hasToolResults: false,
      nowMs: NOW,
    });
    expect(claude404.retryable).toBe(false);
  });

  test("schedules retry on Antigravity trailing ⚠ NOT_FOUND 404 and ignores /compact turns", async () => {
    const dir = await mkdtemp(join(tmpdir(), "smart-router-er-"));
    try {
      const agent = {
        id: "agent-er-1",
        workspaceId: "ws-1",
        provider: "better-paseo-antigravity",
        model: "gemini-4-neon",
        status: "idle",
        cwd: "/tmp/repo",
        title: "Build task",
        archivedAt: null,
        background: false,
        internal: false,
        activeTurn: null,
        lastUserMessageAt: new Date(NOW - 30_000).toISOString(),
        labels: {},
        metadata: {} as Record<string, unknown>,
      };

      let timeline: unknown[] = [
        { turnId: "t-compact", item: { type: "user_message", text: "/compact", messageId: "paseo-idle-compact:1" } },
      ];

      const handle = {
        refresh: async () => ({ agent: { ...agent, metadata: { ...agent.metadata } } }),
        setMetadata: async (patch: Record<string, unknown>) => {
          for (const [k, v] of Object.entries(patch)) {
            if (v === null) delete agent.metadata[k];
            else agent.metadata[k] = v;
          }
        },
        send: async () => {},
        timeline: { refetch: async () => ({ entries: timeline, hasOlder: false, startCursor: null }) },
      };

      const paseo = {
        agents: {
          ref: () => handle,
          list: async () => ({ entries: [{ agent }], pageInfo: { hasMore: false } }),
          subscribe: () => () => {},
        },
        workspaces: { ref: () => ({ refresh: async () => ({ id: "ws-1", background: false }) }) },
        hosts: { list: async () => ({ self: { serverId: "srv-1" }, hosts: [] }) },
      };

      const reporter: FailureReporter = {
        reportFailure: async () => {},
      };

      const coord = new ErrorRetryCoordinator(reporter, {
        indexPath: join(dir, "er.json"),
        legacyIndexPath: join(dir, "legacy-er.json"),
        now: () => NOW,
        checkDiskFreeBytes: async () => 20 * 1024 * 1024 * 1024,
      });

      const compactRes = await coord.onTurnAfter(
        {
          agent: {
            id: agent.id,
            workspaceId: agent.workspaceId,
            parentAgentId: null,
            provider: agent.provider,
            cwd: agent.cwd,
            title: agent.title,
            background: false,
            metadata: {},
          },
          outcome: { kind: "completed" },
          turnId: "t-compact",
        },
        paseo as never,
      );
      expect(compactRes.handled).toBe(false);
      expect(agent.metadata[ERROR_RETRY_METADATA_KEY]).toBeUndefined();

      timeline = [
        { turnId: "t-404", item: { type: "user_message", text: "build plugin" } },
        {
          turnId: "t-404",
          item: {
            type: "assistant_message",
            text: "Working on step 2...\n⚠ NOT_FOUND (code 404): Requested entity was not found.\n",
          },
        },
      ];
      const notFoundRes = await coord.onTurnAfter(
        {
          agent: {
            id: agent.id,
            workspaceId: agent.workspaceId,
            parentAgentId: null,
            provider: agent.provider,
            cwd: agent.cwd,
            title: agent.title,
            background: false,
            metadata: {},
          },
          outcome: { kind: "completed" },
          turnId: "t-404",
        },
        paseo as never,
      );

      expect(notFoundRes.handled).toBe(true);
      expect(agent.metadata[ERROR_RETRY_METADATA_KEY]).toBeTruthy();
      coord.dispose();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
