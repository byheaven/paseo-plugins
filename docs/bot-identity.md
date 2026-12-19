# Bot identity

The plugins in this repository treat a bot's own long-running chat differently from ordinary tasks. This page explains how they recognise one and how to mark your own.

A recognised bot chat:

- appears under the bot's name in Unified Inbox, and can be the chat you return to when the inbox is empty
- can receive errored or quota-blocked tasks from Unified Inbox and Smart Router
- retries transient errors in Smart Router, and leaves quota waits to you
- is compacted automatically by Idle Compact when it goes idle

## Supported bots

| Bots from | Recognised by | Setup |
| --- | --- | --- |
| [`zwmmm/personal-assistants`](https://github.com/zwmmm/personal-assistants) | `personal-assistants.*` metadata | None |
| [`oliexe/paseo-bots`](https://github.com/oliexe/paseo-bots) | `paseo-bots.*` labels | None |
| Any other plugin, or a plain Paseo chat | `bot-identity.*` markers | Below |

All three can run on the same host.

## Mark your own bot

Set these on the agent, as metadata or as labels:

| Key | Value | Meaning |
| --- | --- | --- |
| `bot-identity.id` | Any non-blank string | Required. The same id on several chats means the same bot. Prefix it with your plugin's name, such as `acme-bots:42`. |
| `bot-identity.role` | `resident`, `helper`, `routine` or `delegated` | Optional, defaults to `resident`. |
| `bot-identity.primary` | `true` | Optional. Makes this chat the default return and handoff target. |

Roles describe what the session is for:

- `resident`: the bot's own conversation with its user
- `helper`: internal work such as memory extraction or title generation, hidden from the inbox
- `routine`: a scheduled or event-triggered run
- `delegated`: work the bot was asked to do by another chat

Only `resident` chats get the behaviour listed at the top. The other roles are handled as the tasks they are.

To mark an existing chat from the command line:

```sh
paseo agent update <agent-id> --label bot-identity.id=me:assistant --label bot-identity.primary=true
```

From a plugin, prefer metadata:

```ts
await paseo.agents.ref(agentId).setMetadata({ "bot-identity.id": "acme-bots:42" });
```

### Metadata or labels

If metadata contains any `bot-identity.*` key, labels with that prefix are ignored. The two are never combined.

Paseo does not pass labels to most plugin hooks. Use metadata for chats and helpers created with `background: true`. A label is enough for an ordinary visible chat, although Idle Compact may show it as a task until its first turn finishes.

## Rules for every source

- **Sharing a folder is not identity.** A task in a bot's folder or workspace is still a task.
- **A child is never the bot.** A session with a parent agent is treated as a task even if it carries a bot id.
- **Working roles win.** A session marked as a helper, routine or delegated run by one source is not a resident because of another.
- **Unknown values are ignored.** An unrecognised role or a blank id grants nothing.
- **Identity does not grant approvals.** Marking a chat never lets it run tools without asking. Smart Router's unattended mode guard ignores these markers when it decides whether to raise a session's access.

Anyone who can edit an agent on your host can set these keys. Don't put names, email addresses or other private details in an id.

## Who receives a handoff

Unified Inbox and Smart Router use the first match:

1. The task's parent on its owning host `(serverId, agentId)`, if it is a live resident bot chat.
2. For `paseo-bots`, the chat the task (or its delegated worktree workspace, for tasks created after the marker) is set to report to, provided that chat belongs to an active, non-archived `paseo-bots` bot.
3. The bot named by the **bot match** of your grouping or handoff rule. A `personal-assistants` bot whose name equals the repository also counts here when no rule names a bot.
4. The `personal-assistants` primary bot, or otherwise the single live chat marked `bot-identity.primary` across all online hosts.
5. Any other `personal-assistants` bot.

Closed sessions without a resumable persistence handle are skipped, and a task can never hand off to itself. If two chats are marked primary across hosts, or a rule matches two different bots from other sources, none of them is chosen.

## Known limits

- `paseo-bots` does not mark a main chat. To choose one, add `bot-identity.primary=true` to it (with or without `bot-identity.id`); its workspace name and inbox grouping stay intact.
- A chat you open by hand in a `paseo-bots` workspace has no label, so it counts as a task.
