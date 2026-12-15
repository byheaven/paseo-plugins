# Unified Inbox

Cross-host Paseo inbox and inline chat card plugin that aggregates pending agent questions, tool permission approvals, terminal turn-failure alerts, and unread scheduled summaries across every connected host.

## How it works

Unified Inbox adds a non-blocking `ask_user_async` tool to interactive agent sessions. When an agent needs a decision, it calls `ask_user_async` and ends its turn immediately; the card renders at the bottom of the chat timeline and inside the cross-host Inbox screen. Answering in either surface—or replying directly in chat—settles the card everywhere and keeps history synchronized across devices.

Each connected daemon runs a persistent incremental indexer (`<PASEO_HOME>/plugin-data/paseo-ask-inbox/index-cache.json`) that streams snapshots on connect with per-host fault isolation, so offline or sleeping hosts degrade to a non-blocking status banner while online hosts stay interactive. Pending items are prioritized as approvals, errors, questions, and unread `--no-archive-on-finish` scheduled summaries, grouped automatically by project directory or bot name (with optional custom grouping rules in Settings).

Additional workflows built into the plugin:

- **Multi-question deck & cross-device drafts**: Single-choice questions can auto-send on tap; multi-question cards support per-question skips, previewing recommended defaults, supplementary notes, and persistent drafts synchronized through `<PASEO_HOME>/plugin-data/paseo-ask-inbox/drafts.json`.
- **Report annotations & Today Dashboard**: Scheduled summaries split into annotatable Markdown blocks (`> quote` + note), recognize structured daily-brief headings as a compact dashboard card, and preview `file://` links inside registered Paseo projects in a read-only modal.
- **Decision-archive history**: Per-host bounded history ledger (`<PASEO_HOME>/plugin-data/paseo-ask-inbox/history.json`, merged seamlessly with legacy agent metadata) retains multi-round decisions per session for 30 days (up to 200 entries per host), displays every question's complete option set with chosen and recommended options highlighted, and supports time/project/host grouping, type filtering, and instant search. Clicking Inbox from the sidebar jumps straight to History when pending items are empty.
- **Inbox-first sidebar view**: Optional cross-platform sidebar view selectable under **Settings → Sidebar → Sidebar view** that prioritizes the cross-host inbox queue above a persistent two-category Workspaces drawer (**运行中** and time-grouped **已完成**), defaulting to Workspaces open with only **运行中** expanded and remembering every manual fold/expand change per device.
- **Cooperative failure handoff**: When paired with `paseo-smart-router`, Unified Inbox suppresses transient alerts while smart recovery (quota auto-resume, mid-session failover, Pi subscription fallback, or error auto-retry) is active, and surfaces terminal errors with retry diagnostics plus one-tap delegation to an owning Bot.

## Setup

Requires Paseo `>=0.20.0` (desktop, web, iOS, or Android; inline chat footer cards require Paseo app `>=0.20.3` and fall back gracefully on older apps). Current in-app UI labels and Today Dashboard section headings are Simplified Chinese.

All behavior works out of the box with zero configuration. Under **Settings → Plugins → Unified Inbox**, you can optionally configure per host:

- **Host label prefix to strip**: Trim a repeated prefix from this host's display name.
- **Extra allowed directories**: Additional absolute or `~/` paths allowed for in-inbox file preview beyond the host's registered Paseo projects.
- **Bot handoff guidance**: Extra routing instructions appended when delegating errored sessions to an owning Paseo Bot (`personal-assistants`).
- **Custom project grouping rules & title markers**: JSON rules to map repositories, paths, keywords, or bots into custom Inbox groups and optional per-group bot routing.

## Permissions and limits

Runs inside each local Paseo daemon subprocess and the Paseo client app with no external network destinations outside connected Paseo hosts:

- **Reads**: Agent metadata, labels, pending permissions, tail timeline entries, local schedule metadata, host usage summaries, and text files inside registered Paseo projects (plus configured extra directories, capped at 256 KiB per file and blocking `.env`, `.envrc`, private keys, credentials/service-account files, `.git`, `.ssh`, `.gnupg`, `.aws`, `.kube`, `.docker`, `.paseo`, `.codex`, `.claude`, `.gemini`, and `plugin-data` paths even across symlinks).
- **Writes**: Agent metadata for card state, dismissals, read receipts, terminal error records, and legacy history; atomic JSON cache, draft, and history ledger files under `<PASEO_HOME>/plugin-data/paseo-ask-inbox/`; and plugin settings under `<PASEO_HOME>/plugin-settings/paseo-ask-inbox/`.
- **Actions**: Sends user-confirmed replies, permission approvals/denials, and optional bot-handoff prompts through the owning Paseo host; archives superseded idle `--no-archive-on-finish` schedule runs only when no pending decisions, open tabs, pins, or errors remain.
