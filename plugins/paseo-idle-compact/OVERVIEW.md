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

Starting a new turn cancels and resets the timer immediately. When the idle window expires, the plugin rechecks live token usage, session auto-compaction state, archived and active-turn status, native `/compact` command availability, and compaction-turn guards before queuing `/compact`. Known expired caches skip automatic dispatch. Unknown TTL and manual commands remain eligible. The ledger reserves the source turn before dispatch and attributes measured savings to the matching attempt only. A pending or unverified dispatch is not evidence of a token reduction.

## Visible surfaces

- **Composer pill (`addComposerPillItem` + `ComposerPill`):** remains continuously visible in pure monochrome above every non-archived, non-background-helper interactive conversation (lighting red only on compaction failure; first-class telemetry and compaction for Antigravity, Claude Code, Codex, OMP, and Pi; strict read-only observation fallback for other providers)—including Paseo Bot chats in background workspaces, newly created sessions (`待首轮`), hibernated idle-closed sessions (`-- · 12m`), active runs, countdowns, recent compactions (`已压 3m前`), and failures—using native client agent state as an instant fallback layered with an auto-reconnecting server snapshot subscription. Pressing it opens a concise popover (desktop) or bottom sheet (mobile) with current cache status, context progress, the per-session automatic compaction switch, and **立即压缩** / **看板** / **设置** actions.
- **Cross-host statistics dashboard:** open from the pill popover or Command Center (**Idle Compact dashboard**) for a layered, interactive overview over 7-day or 30-day ranges (and per-host switching when multiple hosts are online): queries each host independently with an 8-second response deadline and background refresh; pairs a hero cache-hit comparison card (entry-call vs whole-turn hit bars against an 80% benchmark) and a compaction-impact card (before→after context shrink bars and follow-up cache hits), an interactive daily hit-rate & turn-volume chart with 80% dashed target, explicit no-activity gaps, compaction markers, and fixed-height hover/tap inspector, and a workload-share engine breakdown with tap-to-expand details and direct settings links.
- **Settings:** preset selectors for context threshold and per-engine idle windows (`0` = observation only) plus a dashboard shortcut under **Settings → Plugins → Idle Compact** (enabling or disabling the plugin itself lives on Paseo's native Plugins toggle).

## Dashboard refresh and recovery

- Each host warms the 30-day and 7-day views after startup. Snapshots stay fresh for one minute. Expiry, a completed turn or a settings change keeps the last result available while one refresh runs per range. The dashboard checks back shortly for the updated result, then resumes minute polling. A forced request waits for a current scan.
- On a first visit with no snapshot, a busy host can report that it is still preparing data. The dashboard retries that host for up to 30 additional requests. A silent host still times out after 8 seconds. A failed refresh keeps the previous figures visible with a warning.
- Each scan checks up to 250 recent files per engine and parses only misses, two files at a time. The summary cache holds up to 2,500 files and 8 MiB of numeric buckets. It skips oversized entries (over 1 MiB) and protects the current scan from eviction under byte pressure. The existing 16 MiB transcript tail, 2 MiB line limit, per-turn samples and five-minute buckets are unchanged.
- The optional local index at `<PASEO_HOME>/plugin-data/paseo-idle-compact/summaries.json` contains hashed file identities, size and timestamp metadata, numeric token and call counts, and format and integrity metadata. It contains no transcript text, prompts or raw paths. The host checks size and modification time on every scan, drops entries unseen for 45 days, and coalesces changes into private atomic replacements. A missing, invalid or incompatible index rebuilds from local logs. Storage failures leave in-memory scanning available and do not block idle compaction.

## Permissions and limits

Runs inside the local Paseo daemon subprocess (requires Paseo `>=0.22.5`; current in-app UI labels are Simplified Chinese), reads local agent metadata, labels, usage, commands, tail timeline entries, and local Antigravity, Claude Code, Codex, OMP, and Pi session transcripts for cache telemetry, persists its compaction ledger atomically under `<PASEO_HOME>/plugin-data/paseo-idle-compact/ledger.json`, writes the `idle-compact.auto` agent metadata override when toggled and records `idle-compact.dispatchedTurn` if dispatch cannot be reserved in the ledger, and queues `/compact` only on the owning host. Sends no data outside connected Paseo hosts.
