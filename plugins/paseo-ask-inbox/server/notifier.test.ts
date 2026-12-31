import assert from "node:assert/strict";
import test from "node:test";
import type { Notice } from "./notice-queue.ts";
import {
  LAST_ERROR_METADATA_KEY,
  PENDING_CARDS_METADATA_KEY,
  QUESTION_DISMISSED_AT_METADATA_KEY,
} from "../shared/ask-card.ts";
import { PARENT_AGENT_ID_LABEL_KEY } from "../shared/bot-identity.ts";
import { PARENT_SERVER_ID_LABEL_KEY } from "../shared/project-classifier.ts";
import { AskNotifier } from "./notifier.ts";

interface MockAgentRecord {
  id: string;
  workspaceId: string | null;
  title: string;
  cwd: string;
  background: boolean;
  archivedAt: string | null;
  labels: Record<string, string>;
  metadata: Record<string, unknown>;
}

function createNotifierHarness(selfServerId: string, records: MockAgentRecord[]) {
  const agents = new Map(records.map((record) => [record.id, record]));
  const notifications: Notice[] = [];
  const notifier = new AskNotifier(async notice => { notifications.push(notice); });

  const paseo = {
    hosts: {
      async list() {
        return { self: { serverId: selfServerId }, hosts: [] };
      },
    },
    agents: {
      ref(id: string) {
        const record = agents.get(id);
        return {
          async refresh() {
            return record ? { agent: record, project: null } : null;
          },
          async setMetadata(patch: Record<string, unknown>) {
            if (!record) return;
            for (const [k, v] of Object.entries(patch)) {
              if (v === null) delete record.metadata[k];
              else record.metadata[k] = v;
            }
          },
        };
      },
    },
  };

  return { notifier, agents, notifications, paseo: paseo as never };
}

test("AskNotifier.onTurnFailed suppresses same-workspace child errors and notifies cross-workspace, cross-host, and standalone errors", async () => {
  const hostAServerId = "srv_host_a";
  const hostBServerId = "srv_host_b";

  const h = createNotifierHarness(hostAServerId, [
    {
      id: "parent-eval",
      workspaceId: "wks_eval",
      title: "#1641 M1 Blind Eval",
      cwd: "/fixtures/demo/alpha",
      background: false,
      archivedAt: null,
      labels: { [PARENT_SERVER_ID_LABEL_KEY]: hostAServerId },
      metadata: {},
    },
    {
      id: "child-judge-1",
      workspaceId: "wks_eval",
      title: "Blind Judge: Alpha M1 Eval (2208)",
      cwd: "/fixtures/demo/alpha",
      background: false,
      archivedAt: null,
      labels: {
        [PARENT_SERVER_ID_LABEL_KEY]: hostAServerId,
        [PARENT_AGENT_ID_LABEL_KEY]: "parent-eval",
      },
      metadata: {},
    },
    {
      id: "bot-alpha",
      workspaceId: "wks_bot_alpha",
      title: "Alpha",
      cwd: "/fixtures/demo/.paseo/plugin-data/personal-assistants/bots/alpha/workspace",
      background: true,
      archivedAt: null,
      labels: {},
      metadata: { "personal-assistants.bot-id": "alpha" },
    },
    {
      id: "task-from-bot",
      workspaceId: "wks_task_ios",
      title: "#2207 iOS scroll jank",
      cwd: "/fixtures/demo/alpha",
      background: false,
      archivedAt: null,
      labels: {
        [PARENT_SERVER_ID_LABEL_KEY]: hostAServerId,
        [PARENT_AGENT_ID_LABEL_KEY]: "bot-alpha",
      },
      metadata: {},
    },
    {
      id: "task-standalone",
      workspaceId: "wks_standalone",
      title: "Standalone workflow task",
      cwd: "/fixtures/demo/notes",
      background: false,
      archivedAt: null,
      labels: {},
      metadata: {},
    },
  ]);

  await h.notifier.onTurnFailed(
    {
      id: "child-judge-1",
      workspaceId: "wks_eval",
      parentAgentId: "parent-eval",
      title: "Blind Judge: Alpha M1 Eval (2208)",
      cwd: "/fixtures/demo/alpha",
      background: false,
      metadata: {},
    },
    "turn-child",
    "You have no credits remaining",
    h.paseo,
  );
  assert.equal(h.notifications.length, 0);
  assert.equal(h.agents.get("child-judge-1")?.metadata[LAST_ERROR_METADATA_KEY], undefined);

  await h.notifier.onTurnFailed(
    {
      id: "task-from-bot",
      workspaceId: "wks_task_ios",
      parentAgentId: "bot-alpha",
      title: "#2207 iOS scroll jank",
      cwd: "/fixtures/demo/alpha",
      background: false,
      metadata: {},
    },
    "turn-bot-task",
    "Quota exceeded",
    h.paseo,
  );
  assert.equal(h.notifications.length, 1);
  assert.equal(h.notifications[0]?.agentId, "task-from-bot");
  assert.ok(h.agents.get("task-from-bot")?.metadata[LAST_ERROR_METADATA_KEY]);

  await h.notifier.onTurnFailed(
    {
      id: "task-standalone",
      workspaceId: "wks_standalone",
      parentAgentId: null,
      title: "Standalone workflow task",
      cwd: "/fixtures/demo/notes",
      background: false,
      metadata: {},
    },
    "turn-standalone",
    "Tool failed",
    h.paseo,
  );
  assert.equal(h.notifications.length, 2);
  assert.equal(h.notifications[1]?.agentId, "task-standalone");
  assert.ok(h.agents.get("task-standalone")?.metadata[LAST_ERROR_METADATA_KEY]);

  const hostBHarness = createNotifierHarness(hostBServerId, [
    {
      id: "parent-eval",
      workspaceId: "wks_shared_name",
      title: "Local unrelated id",
      cwd: "/fixtures/demo/notes",
      background: false,
      archivedAt: null,
      labels: {},
      metadata: {},
    },
    {
      id: "cross-host-task",
      workspaceId: "wks_shared_name",
      title: "Cross-host Host B task",
      cwd: "/fixtures/demo/notes",
      background: false,
      archivedAt: null,
      labels: {
        [PARENT_SERVER_ID_LABEL_KEY]: hostAServerId,
        [PARENT_AGENT_ID_LABEL_KEY]: "parent-eval",
      },
      metadata: {},
    },
  ]);

  await hostBHarness.notifier.onTurnFailed(
    {
      id: "cross-host-task",
      workspaceId: "wks_shared_name",
      parentAgentId: "parent-eval",
      title: "Cross-host Host B task",
      cwd: "/fixtures/demo/notes",
      background: false,
      metadata: {},
    },
    "turn-cross-host",
    "Host B failure",
    hostBHarness.paseo,
  );
  assert.equal(hostBHarness.notifications.length, 1);
  assert.equal(hostBHarness.notifications[0]?.agentId, "cross-host-task");
  assert.ok(hostBHarness.agents.get("cross-host-task")?.metadata[LAST_ERROR_METADATA_KEY]);
});

test("AskNotifier.onTurnCompleted suppresses text-question notification when dismissedAt covers reply and notifies on newer turns", async () => {
  const { notifier, notifications } = createNotifierHarness("host", []);
  let replyTs = "2026-12-08T10:00:05.000Z";
  let replyText = "请选择。\n\n❓ 待你回复\n选 A 还是 B？";
  const agent = {
    id: "agent-dismissed-notify",
    workspaceId: "wks-1",
    title: "Dismissed turn test",
    cwd: "/fixtures/demo/notes",
    background: false,
    archivedAt: null,
    labels: {},
    metadata: {
      [QUESTION_DISMISSED_AT_METADATA_KEY]: "2026-12-08T10:00:10.000Z",
    },
  };
  const paseo = {
    agents: {
      ref() {
        return {
          timeline: {
            async refetch() {
              return {
                error: null,
                agent,
                entries: [
                  {
                    turnId: "turn-1",
                    timestamp: replyTs,
                    item: { type: "assistant_message", text: replyText },
                  },
                ],
              };
            },
          },
        };
      },
    },
  };

  await notifier.onTurnCompleted(agent as never, "turn-1", paseo as never);
  assert.equal(notifications.length, 0);

  replyTs = "2026-12-08T10:02:00.000Z";
  replyText = "第二轮问题。\n\n❓ 待你回复\n确认下一步吗？";
  await notifier.onTurnCompleted(agent as never, "turn-1", paseo as never);
  assert.equal(notifications.length, 1);
});

test("AskNotifier.onTurnCompleted ignores /compact turns even if provider emits assistant text", async () => {
  const { notifier, notifications } = createNotifierHarness("host", []);
  const agent = {
    id: "agent-compact-notify",
    workspaceId: "wks-1",
    title: "Compact notify test",
    cwd: "/fixtures/demo/notes",
    background: false,
    archivedAt: null,
    labels: {},
    metadata: {},
  };
  const paseo = {
    agents: {
      ref() {
        return {
          timeline: {
            async refetch() {
              return {
                error: null,
                agent,
                entries: [
                  {
                    turnId: "turn-compact",
                    timestamp: "2026-12-08T10:05:00.000Z",
                    item: { type: "user_message", text: "/compact" },
                  },
                  {
                    turnId: "turn-compact",
                    timestamp: "2026-12-08T10:05:02.000Z",
                    item: {
                      type: "assistant_message",
                      text: "Compacted.\n\n❓ 待你回复\n假问题",
                    },
                  },
                ],
              };
            },
          },
        };
      },
    },
  };

  await notifier.onTurnCompleted(agent as never, "turn-compact", paseo as never);
  assert.equal(notifications.length, 0);
});

test("scheduled plain reports stay silent while warning-tailed text questions still wait for recovery", async () => {
  const { notifier, notifications } = createNotifierHarness("host", []);
  const agent = {
    id: "scheduled",
    provider: "better-paseo-antigravity",
    labels: { "paseo.schedule-id": "test:schedule" },
    metadata: {} as Record<string, unknown>,
  };
  const turnId = "turn";
  const item = { type: "assistant_message", text: "Scheduled report\n⚠ Remember to save your work." };
  const timeline = { refetch: async () => ({ agent, entries: [{ turnId, item }] }) };
  const paseo = { agents: { ref: () => ({ timeline }) } } as never;
  const pending: Array<() => Promise<void>> = [];

  // Non-blocking scheduled reports never enqueue OS push notifications.
  await notifier.onTurnCompleted(agent, turnId, paseo, (check) => pending.push(check));
  assert.equal(pending.length, 0);
  assert.equal(notifications.length, 0);

  // A scheduled run that explicitly asks the user still defers Antigravity warnings for recovery check.
  item.text = "❓ 待你回复\n需要确认下一步\n⚠ Quota notice";
  await notifier.onTurnCompleted(agent, turnId, paseo, (check) => pending.push(check));
  assert.equal(notifications.length, 0);
  agent.metadata[LAST_ERROR_METADATA_KEY] = {
    turnId,
    message: "Quota notice",
    occurredAt: new Date().toISOString(),
  };
  await pending.shift()!();
  assert.equal(notifications.length, 0);

  delete agent.metadata[LAST_ERROR_METADATA_KEY];
  await notifier.onTurnCompleted(agent, turnId, paseo, (check) => pending.push(check));
  await pending.shift()!();
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0]?.kind, "text-question");

  agent.provider = "other";
  await notifier.onTurnCompleted(agent, turnId, paseo, (check) => pending.push(check));
  assert.equal(pending.length, 0);
  assert.equal(notifications.length, 2);
});

test("AskNotifier.onTurnCompleted skips duplicate notification for a pending card's own turn while still notifying later independent turns", async () => {
  const { notifier, notifications } = createNotifierHarness("host", []);
  const agent = {
    id: "agent-multi-turn-notify",
    title: "Worker Bot",
    provider: "better-paseo-antigravity",
    labels: {},
    metadata: {
      [PENDING_CARDS_METADATA_KEY]: [
        {
          cardId: "card-turn-1",
          createdAt: "2026-12-19T06:00:00.000Z",
          originTurnId: "turn-1",
          questions: [
            {
              id: "q-1",
              number: 1,
              title: "旧问题？",
              options: [{ letter: "A", label: "是", recommended: true }],
              multiSelect: false,
              allowCustom: true,
            },
          ],
          status: "pending",
        },
      ],
    } as Record<string, unknown>,
  };

  let currentTurn = "turn-1";
  let currentTs = "2026-12-19T06:00:05.000Z";
  let currentText = "方案说明。\n\n❓ 待你回复\n请在下方卡片确认。";
  const paseo = {
    agents: {
      ref: () => ({
        timeline: {
          refetch: async () => ({
            agent,
            entries: [
              {
                turnId: currentTurn,
                timestamp: currentTs,
                item: { type: "assistant_message", text: currentText },
              },
            ],
          }),
        },
      }),
    },
  } as never;

  // A tool call only registers intent. Delivery is tested against the published index.
  await notifier.onStructuredCardPosted(agent, {
    cardId: "card-turn-1",
    createdAt: "2026-12-19T06:00:00.000Z",
    originTurnId: "turn-1",
    questions: [
      {
        id: "q-1",
        number: 1,
        title: "旧问题？",
        options: [{ letter: "A", label: "是", recommended: true }],
        multiSelect: false,
        allowCustom: true,
      },
    ],
    status: "pending",
  }, paseo);
  assert.deepEqual(notifications, [{ kind: "structured-question", agentId: agent.id, cardId: "card-turn-1" }]);
  notifications.length = 0;

  // The same turn already owns a pending card.
  await notifier.onTurnCompleted(agent, "turn-1", paseo);
  assert.equal(notifications.length, 0);

  // Later independent turn without a structured card still notifies cleanly.
  currentTurn = "turn-2";
  currentTs = "2026-12-19T06:05:00.000Z";
  currentText = "补充问题如下：\n\n❓ 待你回复\n是否继续推进？";
  await notifier.onTurnCompleted(agent, "turn-2", paseo);
  assert.equal(notifications.length, 1);
});

test("turn notifications check the parent's role and workspace without silencing native requests", async () => {
  const { notifier, notifications } = createNotifierHarness("local", []);
  const agent = { id: "review", workspaceId: "task", labels: { "paseo.parent-agent-id": "owner" } };
  const parent = { id: "owner", workspaceId: "task", metadata: {} as Record<string, string> };
  const item = { type: "assistant_message", text: "1. 选择\nA. 继续（推荐）\nB. 停止\n❓ 待你回复\n请选择。" };
  const paseo = {
    hosts: { list: async () => ({ self: { serverId: "local" } }) },
    agents: { ref: (id: string) => ({
      refresh: async () => ({ agent: id === "owner" ? parent : agent }),
      timeline: { refetch: async () => ({ agent, entries: [{ turnId: "turn", item }] }) },
    }) },
  } as never;
  await notifier.onTurnCompleted({ id: agent.id }, "turn", paseo);
  parent.workspaceId = "other";
  await notifier.onTurnCompleted(agent, "turn", paseo);
  await notifier.onPermissionRequested(agent, { id: "q", kind: "question" }, paseo);
  await notifier.onPermissionRequested(agent, { id: "tool", kind: "tool", name: "read" }, paseo);
  assert.deepEqual(notifications.map(n => n.kind), ["native-question", "permission"]);
  parent.metadata["personal-assistants.bot-id"] = "owner";
  await notifier.onTurnCompleted(agent, "turn", paseo);
  assert.equal(notifications.at(-1)?.kind, "text-question");
});

test("foreground helpers declared only through labels never send turn or permission notifications", async () => {
  for (const helperLabels of [
    { "bot-identity.id": "acme:1", "bot-identity.role": "helper" },
    { "paseo-bots.helper": "auto-rename" },
  ]) {
    const { notifier, notifications } = createNotifierHarness("local", []);
    const fullAgent = { id: "fg-helper", workspaceId: "wks-1", title: "Helper", labels: helperLabels, metadata: {} };
    const hookAgent = { id: "fg-helper", workspaceId: "wks-1", title: "Helper", background: false, metadata: {} };
    const item = { type: "assistant_message", text: "1. 选择\nA. 是（推荐）\nB. 否\n❓ 待你回复\n确认？" };
    const paseo = {
      hosts: { list: async () => ({ self: { serverId: "local" } }) },
      agents: {
        ref: () => ({
          refresh: async () => ({ agent: fullAgent }),
          setMetadata: async () => {},
          timeline: { refetch: async () => ({ agent: fullAgent, entries: [{ turnId: "t1", item }] }) },
        }),
      },
    } as never;

    await notifier.onTurnCompleted(hookAgent, "t1", paseo);
    await notifier.onPermissionRequested(hookAgent, { id: "perm-1", kind: "tool", name: "read" }, paseo);
    await notifier.onTurnFailed(hookAgent, "t1", "boom", paseo);
    assert.deepEqual(notifications, []);
  }
});

test("AskNotifier.onPermissionRequested notifies surfaced Claude compound dangerousRemoval immediately while retaining dispatched 20s grace", async () => {
  const compoundReq = {
    id: "perm-rm-1",
    kind: "tool",
    name: "Bash",
    description:
      "Dangerous rm operation on '../probe/*': Claude Code can't follow the directory changes in this command, so it can't tell what that would remove",
    input: { command: "cd /tmp/demo/src && rm ../probe/*" },
  };
  const { notifier, notifications } = createNotifierHarness("local", []);
  const bypassAgent = {
    id: "claude-bypass",
    provider: "claude",
    workspaceId: "wks-null",
    currentModeId: "bypassPermissions",
    labels: {},
    metadata: {},
    pendingPermissions: [compoundReq],
  };
  const customScheduledAgent = {
    id: "work-scheduled",
    provider: "work",
    workspaceId: "wks-null",
    currentModeId: "bypassPermissions",
    labels: { "paseo.schedule-id": "sched-1" },
    metadata: {},
    pendingPermissions: [compoundReq],
  };
  const manualAgent = {
    id: "claude-manual",
    provider: "claude",
    workspaceId: "wks-null",
    currentModeId: "default",
    labels: {},
    metadata: {},
    pendingPermissions: [compoundReq],
  };
  const optOutAgent = {
    id: "claude-optout",
    provider: "claude",
    workspaceId: "wks-null",
    currentModeId: "bypassPermissions",
    labels: { "smart-router.keep-mode": "true" },
    metadata: {},
    pendingPermissions: [compoundReq],
  };
  const map = new Map([
    [bypassAgent.id, bypassAgent],
    [customScheduledAgent.id, customScheduledAgent],
    [manualAgent.id, manualAgent],
    [optOutAgent.id, optOutAgent],
  ]);
  const paseo = {
    hosts: { list: async () => ({ self: { serverId: "local" } }) },
    agents: {
      ref: (id: string) => ({
        refresh: async () => ({ agent: map.get(id), project: null }),
      }),
    },
  } as never;

  const beforeMs = Date.now();
  await notifier.onPermissionRequested(bypassAgent, compoundReq, paseo);
  await notifier.onPermissionRequested(customScheduledAgent, compoundReq, paseo);
  await notifier.onPermissionRequested(manualAgent, compoundReq, paseo);
  await notifier.onPermissionRequested(optOutAgent, compoundReq, paseo);

  assert.equal(notifications.length, 4);
  const byAgent = new Map(notifications.map((n) => [n.agentId, n]));
  // Non-dispatched Claude bypass requests that still surface past agent.permission.before notify immediately.
  assert.equal(byAgent.get("claude-bypass")?.notBefore, undefined);
  assert.equal(byAgent.get("claude-manual")?.notBefore, undefined);
  assert.equal(byAgent.get("claude-optout")?.notBefore, undefined);
  // Dispatched scheduled tasks still keep the 20s NativeModeGuard grace window.
  const scheduledNotice = byAgent.get("work-scheduled");
  assert.ok(scheduledNotice && scheduledNotice.kind === "permission");
  assert.ok(
    typeof scheduledNotice.notBefore === "number" &&
      scheduledNotice.notBefore >= beforeMs + 19_000 &&
      scheduledNotice.notBefore <= beforeMs + 22_000,
    "expected 20s dispatched grace notBefore for work-scheduled",
  );
});
