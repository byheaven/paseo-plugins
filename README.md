# Paseo Plugins

A monorepo of independently installable [Paseo](https://paseo.sh) plugins for multi-host agent workflows.

[中文文档](README.zh-CN.md)

## Plugins

### Design Canvas (`paseo-design-canvas`)

An interactive multi-model design canvas for Paseo (English & Simplified Chinese UI; forked from MIT-licensed `961853266hyt/paseo-plugins:plugins/design-canvas`): renders offline HTML/CSS/SVG artboards beside your conversation in the right Explorer sidebar by default, supports pinned element comments, visual tweaks, inline text/move edits, cross-model target-agent selection with non-interrupting queued delivery, archived session restoration from Design Home, one-click Retina PNG export (single artboard & batch `.zip`), local image drag-and-drop / clipboard paste, and external zero-pollution storage (`~/.paseo/design-canvas/`).

- **Install from Git**:
  ```sh
  paseo plugin install git:byheaven/paseo-plugins:plugins/paseo-design-canvas
  ```
- **Overview & capabilities**: [plugins/paseo-design-canvas/OVERVIEW.md](plugins/paseo-design-canvas/OVERVIEW.md)

### Unified Inbox (`paseo-ask-inbox`)

Cross-host inbox and inline chat card plugin for Paseo (currently Chinese UI copy): aggregates non-blocking `ask_user_async` question cards, plain-text reply markers, native tool permission approvals, terminal error alerts, and unread scheduled reports across connected hosts—with embedded live chat, cross-device persistent drafts, block-level report annotations, an optional inbox-first sidebar view, and one-tap bot handoff for terminal failures.

- **Install from Git**:
  ```sh
  paseo plugin install git:byheaven/paseo-plugins:plugins/paseo-ask-inbox
  ```
- **Overview & capabilities**: [plugins/paseo-ask-inbox/OVERVIEW.md](plugins/paseo-ask-inbox/OVERVIEW.md)

### Smart Router (`paseo-smart-router`)

Native creation-time multi-provider smart routing and unified session recovery plugin for Paseo (currently Chinese UI copy): registers a virtual `smart-router` provider that rewrites new sessions in `agent.create.before` directly onto native host providers (`claude`, `codex`, `better-paseo-antigravity`, and more) with zero proxy overhead, selects tiers by live quota burn urgency and expiring-window priority, adapts Codex `service_tier` pace automatically, keeps aggregated multi-pool quotas visible inside `list_profiles`, and unifies mid-session quota failover (`>=30m` wait auto-switch), auto-resume, Pi subscription fallback, transient error auto-retry, and `switch_agent_provider`.

- **Install from Git**:
  ```sh
  paseo plugin install git:byheaven/paseo-plugins:plugins/paseo-smart-router
  ```
- **Overview & capabilities**: [plugins/paseo-smart-router/OVERVIEW.md](plugins/paseo-smart-router/OVERVIEW.md)

### Idle Compact (`paseo-idle-compact`)

Automatically runs native `/compact` on idle long-context bot conversations (with a per-session opt-in toggle in the composer pill for any normal workspace conversation) after per-provider prompt-cache windows expire, displays live entry-call cache hit ratio and idle duration above the composer across Antigravity, Claude Code, and Codex, and tracks compaction impact and cache-hit trends in a cross-host dashboard (currently Chinese UI copy).

- **Install from Git**:
  ```sh
  paseo plugin install git:byheaven/paseo-plugins:plugins/paseo-idle-compact
  ```
- **Overview & capabilities**: [plugins/paseo-idle-compact/OVERVIEW.md](plugins/paseo-idle-compact/OVERVIEW.md)

## Bots

All three plugins recognise bot chats from [`zwmmm/personal-assistants`](https://github.com/zwmmm/personal-assistants) and [`oliexe/paseo-bots`](https://github.com/oliexe/paseo-bots). Any other plugin or plain Paseo chat can opt in with the markers in [Bot identity](docs/bot-identity.md).

## Updating Installed Plugins

When installed from Git, update all plugins on a host directly against `main`:

```sh
paseo plugin update --all --yes
```

For a remote daemon host:

```sh
paseo --host <host:port> plugin update --all --yes
```

## Development

Each plugin is self-contained and includes its own typecheck and unit test suite. `paseo-ask-inbox` and `paseo-idle-compact` have zero non-host runtime dependencies (`@getpaseo/plugin`, `react`, `react-native`, `@tanstack/react-query`, and `zod` are provided by Paseo); `paseo-smart-router` also depends on `@getpaseo/client`, installed from its committed `package-lock.json` via `paseo-plugin.json`'s `build` step.

```sh
# Design Canvas
(cd plugins/paseo-design-canvas && npm ci --ignore-scripts && npm run typecheck && npm test)

# Unified Inbox
(cd plugins/paseo-ask-inbox && npm ci --ignore-scripts && npm run typecheck && npm test)

# Idle Compact
(cd plugins/paseo-idle-compact && npm ci --ignore-scripts && npm run typecheck && npm test)

# Smart Router
(cd plugins/paseo-smart-router && npm ci --ignore-scripts && npm run typecheck && npm test)
```

Source shared by several plugins lives in `common/`. Each plugin carries a copy so it can be installed and packed on its own. Edit the original, then sync and test it:

```sh
node scripts/sync-common.mjs
bun test common
```

## License

[MIT](LICENSE)
