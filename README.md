# Paseo Plugins

A monorepo of independently installable [Paseo](https://paseo.sh) plugins for multi-host agent workflows.

[中文文档](README.zh-CN.md)

## Plugins

### Unified Inbox (`paseo-ask-inbox`)

Cross-host inbox and inline chat card plugin for Paseo (currently Chinese UI copy): aggregates non-blocking `ask_user_async` question cards, plain-text reply markers, native tool permission approvals, transient error alerts, and unread scheduled reports across connected hosts—with embedded live chat, cross-device persistent drafts, block-level report annotations, an optional inbox-first sidebar view, automatic quota recovery, and transient error auto-retry.

- **Install from Git**:
  ```sh
  paseo plugin install git:byheaven/paseo-plugins:plugins/paseo-ask-inbox
  ```
- **Overview & capabilities**: [plugins/paseo-ask-inbox/OVERVIEW.md](plugins/paseo-ask-inbox/OVERVIEW.md)

### Idle Compact (`paseo-idle-compact`)

Automatically runs native `/compact` on idle long-context Paseo Bot conversations (`personal-assistants`, with a per-session opt-in toggle in the composer pill for any normal workspace conversation) after per-provider prompt-cache windows expire, displays live entry-call cache hit ratio and idle duration above the composer across Antigravity, Claude Code, and Codex, and tracks compaction impact and cache-hit trends in a cross-host dashboard (currently Chinese UI copy).

- **Install from Git**:
  ```sh
  paseo plugin install git:byheaven/paseo-plugins:plugins/paseo-idle-compact
  ```
- **Overview & capabilities**: [plugins/paseo-idle-compact/OVERVIEW.md](plugins/paseo-idle-compact/OVERVIEW.md)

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

Each plugin is self-contained with zero non-host runtime dependencies (`@getpaseo/plugin`, `react`, `react-native`, `@tanstack/react-query`, and `zod` are provided by Paseo) and includes its own typecheck and unit test suite.

```sh
# Unified Inbox
cd plugins/paseo-ask-inbox
npm ci --ignore-scripts
npm run typecheck
npm test

# Idle Compact
cd plugins/paseo-idle-compact
npm ci --ignore-scripts
npm run typecheck
npm test
```

## License

[MIT](LICENSE)
