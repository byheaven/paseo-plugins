# Idle Compact

Automatically runs native `/compact` on long-lived Paseo Bot conversations after they stay idle past a per-provider cache window, surfaces live prompt-cache hit rate and idle duration above the composer across Antigravity, Claude Code, Codex, OMP, and Pi (with read-only fallback observation for other native providers), and tracks plugin-triggered compaction outcomes and savings in a persistent cross-host dashboard.

## How it works

Automatic idle compaction applies by default only to interactive chat sessions belonging to bots: `personal-assistants`, `oliexe/paseo-bots`, and any chat carrying the [`bot-identity.*` markers](https://github.com/byheaven/paseo-plugins/blob/main/docs/bot-identity.md). Background helpers, delegated subagents, routines and schedules are excluded, as are tasks that only share a bot's folder. Normal task workspaces and scheduled tasks (`paseo.schedule-id`) stay passive by default while keeping their cache-status composer pill, popover controls, and manual `/compact` action.

Each session has a persistent per-session automatic compaction switch in its composer pill popover, stored in agent metadata (`idle-compact.auto`), so you can opt in an individual long-running task or opt out a specific Bot chat without changing global defaults.

After each completed turn on an auto-enabled session whose context usage reaches the configured token threshold (default 200,000 tokens), the daemon arms a per-agent idle timer:

- Antigravity: 30 minutes idle (default)
- Claude Code: 50 minutes idle (default, aligned to the 1-hour prompt cache window)
- Codex: 30 minutes idle (default; setting 0 disables automatic compaction while keeping read-only cache observation in the composer pill)
- OMP: 0 minutes idle (default observation-only so it does not compete with OMP's built-in lossless cold-resumption compaction, with full `~/.omp/agent/sessions` telemetry and optional opt-in idle window)
- Pi: 30 minutes idle (default, with JSONL transcript cache telemetry and compaction-boundary tracking)

Starting a new turn cancels and resets the timer immediately. When the idle window expires, the plugin rechecks live token usage, session auto-compaction state, archived and active-turn status, native `/compact` command availability, and compaction-turn guards before queuing `/compact`.

## Visible surfaces

- **Composer pill (`addComposerPillItem` + `ComposerPill`):** remains continuously visible above every non-archived, non-background-helper interactive conversation (first-class telemetry and compaction for Antigravity, Claude Code, Codex, OMP, and Pi; strict read-only observation fallback for other providers)—including Paseo Bot chats in background workspaces, newly created sessions (`待首轮`), hibernated idle-closed sessions (`-- · 12m`), active runs, countdowns, recent compactions (`已压 3m前`), and failures—using native client agent state as an instant fallback layered with an auto-reconnecting server snapshot subscription. Pressing it opens a concise popover (desktop) or bottom sheet (mobile) with current cache status, context progress, the per-session automatic compaction switch, and **立即压缩** / **看板** / **设置** actions.
- **Cross-host statistics dashboard:** open from the pill popover or Command Center (**Idle Compact dashboard**) for a layered, interactive overview over 7-day or 30-day ranges (and per-host switching when multiple hosts are online): queries each host independently with an 8s per-host soft timeout backed by startup-warmed 15s caching; pairs a hero cache-hit comparison card (entry-call vs whole-turn hit bars against an 80% benchmark) and a compaction-impact card (before→after context shrink bars and follow-up cache hits), an interactive daily hit-rate & turn-volume chart with 80% dashed target, explicit no-activity gaps, compaction markers, and fixed-height hover/tap inspector, and a workload-share engine breakdown with tap-to-expand details and direct settings links.
- **Settings:** preset selectors for context threshold and per-engine idle windows (`0` = observation only) plus a dashboard shortcut under **Settings → Plugins → Idle Compact** (enabling or disabling the plugin itself lives on Paseo's native Plugins toggle).

## Permissions and limits

Runs inside the local Paseo daemon subprocess (requires Paseo `>=0.20.0`; current in-app UI labels are Simplified Chinese), reads local agent metadata, labels, usage, commands, tail timeline entries, and local Antigravity, Claude Code, Codex, OMP, and Pi session transcripts for cache telemetry, persists its compaction ledger atomically under `<PASEO_HOME>/plugin-data/paseo-idle-compact/ledger.json`, writes only the `idle-compact.auto` agent metadata override when toggled, and queues `/compact` only on the owning host. Sends no data outside connected Paseo hosts.
