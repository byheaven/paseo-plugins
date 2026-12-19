import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { setImmediate } from "node:timers/promises";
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
  const notifications: Array<{
    title: string;
    body: string;
    key: string;
    open?: Record<string, unknown>;
    data?: Record<string, unknown>;
  }> = [];

  const server = {
    notifications: {
      async send(payload: {
        title: string;
        body: string;
        key: string;
        open?: Record<string, unknown>;
        data?: Record<string, unknown>;
      }) {
        notifications.push({
          title: payload.title,
          body: payload.body,
          key: payload.key,
          ...(payload.open ? { open: payload.open } : {}),
          ...(payload.data ? { data: payload.data } : {}),
        });
      },
    },
  };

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

  const notifier = new AskNotifier(server as never);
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
  assert.equal(h.notifications[0]?.title, "#2207 iOS scroll jank");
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
  assert.equal(h.notifications[1]?.title, "Standalone workflow task");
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
  assert.equal(hostBHarness.notifications[0]?.title, "Cross-host Host B task");
  assert.ok(hostBHarness.agents.get("cross-host-task")?.metadata[LAST_ERROR_METADATA_KEY]);
});

test("AskNotifier.onTurnCompleted suppresses text-question notification when dismissedAt covers reply and notifies on newer turns", async () => {
  const notifications: Array<{ title: string; body: string; key: string }> = [];
  const server = {
    notifications: {
      async send(payload: { title: string; body: string; key: string }) {
        notifications.push({ title: payload.title, body: payload.body, key: payload.key });
      },
    },
  };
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

  const notifier = new AskNotifier(server as never);
  await notifier.onTurnCompleted(agent as never, "turn-1", paseo as never);
  assert.equal(notifications.length, 0);

  replyTs = "2026-12-08T10:02:00.000Z";
  replyText = "第二轮问题。\n\n❓ 待你回复\n确认下一步吗？";
  await notifier.onTurnCompleted(agent as never, "turn-1", paseo as never);
  assert.equal(notifications.length, 1);
});

test("AskNotifier.onTurnCompleted ignores /compact turns even if provider emits assistant text", async () => {
  const notifications: Array<{ title: string; body: string; key: string }> = [];
  const server = {
    notifications: {
      async send(payload: { title: string; body: string; key: string }) {
        notifications.push({ title: payload.title, body: payload.body, key: payload.key });
      },
    },
  };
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

  const notifier = new AskNotifier(server as never);
  await notifier.onTurnCompleted(agent as never, "turn-compact", paseo as never);
  assert.equal(notifications.length, 0);
});

test("a scheduled warning waits for recovery and only notifies if still a report", async () => {
  const { notifier, notifications } = createNotifierHarness("host", []);
  const agent = {
    id: "scheduled",
    provider: "better-paseo-antigravity",
    labels: { "paseo.schedule-id": "test:schedule" },
    metadata: {} as Record<string, unknown>,
  };
  const turnId = "turn";
  const item = { type: "assistant_message", text: "\n⚠ Authentication failed\n" };
  const timeline = { refetch: async () => ({ agent, entries: [{ turnId, item }] }) };
  const paseo = { agents: { ref: () => ({ timeline }) } } as never;
  const pending: Array<() => Promise<void>> = [];
  await notifier.onTurnCompleted(agent, turnId, paseo, (check) => pending.push(check));
  assert.equal(notifications.length, 0);
  agent.metadata[LAST_ERROR_METADATA_KEY] = {
    turnId,
    message: "Authentication failed",
    occurredAt: new Date().toISOString(),
  };
  await pending.shift()!();
  assert.equal(notifications.length, 0);

  delete agent.metadata[LAST_ERROR_METADATA_KEY];
  item.text = "Report\n⚠ Remember to save your work.";
  await notifier.onTurnCompleted(agent, turnId, paseo, (check) => pending.push(check));
  await pending.shift()!();
  assert.equal(notifications.length, 1);

  agent.provider = "other";
  item.text = "Another report\n⚠ Remember to save your work.";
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

  // Structured card push notification carries cardId for exact multi-card deep linking.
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
  });
  assert.equal(notifications.length, 1);
  assert.equal((notifications[0]?.data as { cardId?: string })?.cardId, "card-turn-1");
  notifications.length = 0;

  // Same originTurnId as pending card: already notified via onStructuredCardPosted, so skip duplicate.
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
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    await notifier.onPermissionRequested(agent, { id: "tool", kind: "tool", name: "read" }, paseo);
    mock.timers.tick(20_000);
    await setImmediate();
  } finally {
    mock.timers.reset();
  }
  assert.deepEqual(notifications.map(n => n.key.split(":")[0]), ["ask-native", "ask-perm"]);
  parent.metadata["personal-assistants.bot-id"] = "owner";
  await notifier.onTurnCompleted(agent, "turn", paseo);
  assert.ok(notifications.at(-1)?.key.startsWith("ask-text:"));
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
