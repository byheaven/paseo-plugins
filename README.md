# Paseo Plugins

A monorepo of independently installable [Paseo](https://paseo.sh) plugins for multi-host agent workflows.

[中文文档](README.zh-CN.md)

## Plugins

### Design Canvas (`paseo-design-canvas`)

An interactive multi-model design canvas for Paseo (English & Simplified Chinese UI; forked from MIT-licensed `961853266hyt/paseo-plugins:plugins/design-canvas`): renders offline HTML/CSS/SVG artboards beside your conversation in the right Explorer sidebar by default, supports pinned element comments, visual tweaks, inline text/move edits, cross-model target-agent selection with non-interrupting queued delivery, archived session restoration from Design Home, one-click Retina PNG export (single artboard & batch `.zip`), local image drag-and-drop / clipboard paste, and external zero-pollution storage (`~/.paseo/design-canvas/`).

- **Install (recommended — per-plugin static registry pin)**:
  ```sh
  paseo plugin install byheaven.github.io/byheaven/paseo-design-canvas
  ```
- **Overview & capabilities**: [plugins/paseo-design-canvas/OVERVIEW.md](plugins/paseo-design-canvas/OVERVIEW.md)

### Unified Inbox (`paseo-ask-inbox`)

Cross-host inbox and inline chat card plugin for Paseo (currently Chinese UI copy): aggregates non-blocking `ask_user_async` question cards, plain-text reply markers, native tool permission approvals, terminal error alerts, and unread scheduled reports across connected hosts—with embedded live chat, cross-device persistent drafts, block-level report annotations, an optional inbox-first sidebar view, and one-tap bot handoff for terminal failures.

- **Install (recommended — per-plugin static registry pin)**:
  ```sh
  paseo plugin install byheaven.github.io/byheaven/paseo-ask-inbox
  ```
- **Overview & capabilities**: [plugins/paseo-ask-inbox/OVERVIEW.md](plugins/paseo-ask-inbox/OVERVIEW.md)

### Smart Router (`paseo-smart-router`)

Native creation-time multi-provider smart routing and unified session recovery plugin for Paseo (currently Chinese UI copy): registers a virtual `smart-router` provider that rewrites new sessions in `agent.create.before` directly onto native host providers (`claude`, `codex`, `better-paseo-antigravity`, and more) with zero proxy overhead, selects tiers by live quota burn urgency and expiring-window priority, adapts Codex `service_tier` pace automatically, keeps aggregated multi-pool quotas visible inside `list_profiles`, and unifies mid-session quota failover (`>=30m` wait auto-switch), auto-resume, Pi subscription fallback, transient error auto-retry, and `switch_agent_provider`.

- **Install (recommended — per-plugin static registry pin)**:
  ```sh
  paseo plugin install byheaven.github.io/byheaven/paseo-smart-router
  ```
- **Overview & capabilities**: [plugins/paseo-smart-router/OVERVIEW.md](plugins/paseo-smart-router/OVERVIEW.md)

### Idle Compact (`paseo-idle-compact`)

Automatically runs native `/compact` on idle long-context bot conversations (with a per-session opt-in toggle in the composer pill for any normal workspace conversation) after per-provider prompt-cache windows expire, displays live entry-call cache hit ratio and idle duration above the composer across Antigravity, Claude Code, and Codex, and tracks compaction impact and cache-hit trends in a cross-host dashboard (currently Chinese UI copy).

- **Install (recommended — per-plugin static registry pin)**:
  ```sh
  paseo plugin install byheaven.github.io/byheaven/paseo-idle-compact
  ```
- **Overview & capabilities**: [plugins/paseo-idle-compact/OVERVIEW.md](plugins/paseo-idle-compact/OVERVIEW.md)

## Bots

All three plugins recognise bot chats from [`zwmmm/personal-assistants`](https://github.com/zwmmm/personal-assistants) and [`oliexe/paseo-bots`](https://github.com/oliexe/paseo-bots). Any other plugin or plain Paseo chat can opt in with the markers in [Bot identity](docs/bot-identity.md).

## Updating Installed Plugins

Each plugin publishes its own verified commit pin at `https://byheaven.github.io/plugins/byheaven/<plugin-id>.json` automatically after `main` CI passes. Only plugins whose `plugins/<plugin-id>/` subtree changed advance their pin, so updating one plugin never triggers false update prompts on untouched siblings (direct `git:byheaven/paseo-plugins:plugins/<id>` installs remain possible, but track monorepo `main` HEAD across all four plugins).

Update specific plugins by ID (avoid `--all` when unrelated third-party plugins are installed; update `paseo-ask-inbox` before `paseo-smart-router` when both have updates):

```sh
paseo plugin update paseo-ask-inbox --yes
paseo plugin update paseo-smart-router --yes
paseo plugin update paseo-design-canvas --yes
paseo plugin update paseo-idle-compact --yes
```

For a remote daemon host, add `--host <host:port>` before `plugin`:

```sh
paseo --host <host:port> plugin update paseo-ask-inbox --yes
```

To roll back a registry-installed plugin, push a forward `git revert` commit on `main` (Paseo registry pins do not accept `--ref` downgrades and treat ancestor pins as `installed-newer`).

### Migrating from Direct Git Installs (Preserve Settings)

Existing direct `git:` installs cannot switch to the static registry via `paseo plugin update`, reinstalling directly fails with an ID conflict, and `paseo plugin remove` deletes `~/.paseo/plugin-settings/<plugin-id>/` (including non-RPC files such as `renderer.json`) while preserving `~/.paseo/plugin-data/<plugin-id>/`. Run this sequence on the daemon host for each plugin (migrate `paseo-ask-inbox` before `paseo-smart-router` during a quiet window with no active turns):

```sh
id=paseo-ask-inbox
backup="$HOME/tmp/paseo-plugin-settings-backup/$id"
mkdir -p "$(dirname "$backup")"
[ -d "$HOME/.paseo/plugin-settings/$id" ] && cp -a "$HOME/.paseo/plugin-settings/$id" "$backup"
paseo plugin remove "$id"
[ -d "$backup" ] && cp -a "$backup" "$HOME/.paseo/plugin-settings/$id"
paseo plugin install "byheaven.github.io/byheaven/$id"
paseo plugin ls "$id" --json
```

## Development

Use Bun 1.5 or newer for isolated parallel tests and virtual timers. Root checks are development-only. Each plugin installs independently.

```sh
npm ci --ignore-scripts
npm run lint
npm run check:waits -- origin/main
```

The wait check compares test timer calls against the given Git revision (default `HEAD`). Await an event for I/O and advance a virtual clock for deadlines. If a timer is itself under test, explain it directly above the call with `// test-timer: ...`.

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
