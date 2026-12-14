# Smart Router

Quota-aware multi-provider smart routing, dynamic Codex Fast pacing, aggregated usage reporting, and unified session recovery (in-route failover, quota auto-resume, Pi Google Ultra fallback, and transient error retry) for Paseo.

## How it works

Smart Router registers a virtual `smart-router` provider whose model list mirrors the routes configured in host-scoped plugin settings (**Settings → Plugins → Smart Router**). When any new session is created via an `agentProfile`, the composer, MCP `create_agent`, or a schedule targeting `smart-router/<routeId>`, the `agent.create.before` hook evaluates host provider availability and cached live subscription quota, rewrites the session directly onto the winning native provider/model/mode/thinking/options before open (zero proxy process at runtime), records provenance in `smart-router.route` agent metadata, and logs the decision locally.

- **Tiered expiring-first routing:** evaluates candidates in strict `primary → secondary → fallback` tier order; within a tier under the `expiring` strategy, pools resetting within the configured expiring window (default 24 h with >5% remaining) take priority, followed by highest burn urgency (`remainingPct / hoursToReset`). Pools exceeding the weekly cutoff (default 95%), exhausted in their 5 h session window, disabled/unavailable on the host, or flagged as Free / paid-credits accounts are automatically skipped.
- **Dynamic Codex Fast pacing:** when a route resolves to `codex`, computes linear weekly pace lead (`used% - elapsed%`) from live subscription readings and switches `service_tier` between `priority` and `default` with a configurable hysteresis deadband (default disable ≥ +25 pp or ≥ 90% used, resume ≤ +15 pp, expiring sprint override ≤ 36 h with > 10% remaining).
- **Aggregated usage source:** exposes a host-level `smart-router` usage source (with `summary: false` so it stays out of compact usage bars) that keeps live subscription pool windows and live per-route winners embedded in `list_profiles` even when `daemon.agentProfiles` keeps only smart routes.
- **Unified session recovery:** owns the `switch_agent_provider` tool and serial `agent.turn.after` recovery chain (`PiFallback → AutoResume / In-Route Failover → ErrorRetry`):
  - Routed sessions hitting a rate limit with wait ≥ 30 minutes (configurable) automatically switch in-place to the next healthy subscription candidate in the same route (respecting high-risk unsettled tool guards and anti-loop limits); shorter waits stay on the same engine to preserve prompt cache, and exhausted/unrouted ≥ 5 h limits hand off to the owning Bot.
  - Recoverable process exits, transport/pipe disconnects, upstream 5xx bursts, Antigravity silent empty turns, and Antigravity upstream `NOT_FOUND (code 404): Requested entity was not found` drops retry automatically with backoff, disk-space preflight, high-risk tool guards, and `/compact` immunity, escalating structured diagnostics via `ask-inbox.lastError`.

## Visible surfaces

- **Settings (`Settings → Plugins → Smart Router`):** live route cards with real-time dry-run winners, Codex Fast pace status, structured route/candidate editor backed by discovered host providers, progressive-disclosure policy & recovery tuning, JSON import/export, and recent routing decision log.
- **Unified composer pill, workspace badge, and header popover:** shows active retry/resume countdowns and actions (or a calm route provenance pill for routed sessions) with zero dual-pill clutter.

## Upgrading alongside Unified Inbox

Smart Router owns `switch_agent_provider` and all automatic session recovery (`AutoResume`, in-route failover, `PiFallback`, and `ErrorRetry`). On hosts already running an earlier version of `paseo-ask-inbox`, update `paseo-ask-inbox` to its slimmed release first before enabling `paseo-smart-router` so the shared `switch_agent_provider` tool name never collides.

## Permissions and limits

Runs inside the local Paseo daemon subprocess (requires Paseo `>=0.20.0`; current in-app UI labels are Simplified Chinese). Reads local host config (`<PASEO_HOME>/config.json`), live provider snapshots/usage, and agent tail timeline entries; persists recent decisions and recovery indexes under `<PASEO_HOME>/plugin-data/paseo-smart-router/`; writes `smart-router.*` and `ask-inbox.lastError` agent metadata; and uses native daemon WebSocket `agent.provider.switch.request` for in-place switches. Sends no data outside connected Paseo hosts.
