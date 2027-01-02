# Repository Guide (`byheaven/paseo-plugins`)

## Layout & Shared Source

- Four independently installable Paseo plugins live under `plugins/<plugin-id>/`: `paseo-ask-inbox`, `paseo-design-canvas`, `paseo-idle-compact`, and `paseo-smart-router`.
- Shared source lives in `common/` and is copied into each consuming plugin so every plugin builds and packs standalone. After editing `common/`, run `node scripts/sync-common.mjs` and verify `node scripts/sync-common.mjs --check` plus `bun test common scripts`.
- Keep this public repository strictly generic and sanitized: no personal emails, local home paths, host names/IPs, bot/schedule IDs, or private configs. Commit author and committer must use GitHub's noreply identity (`30173023+byheaven@users.noreply.github.com`).

## Verification

- After installing plugin devDependencies, run `node scripts/check-creation-queue.mjs` (or pass a plugin ID). Exercise new `agent.create.before` and `agent.open.before` paths in this harness. Paseo queues same-agent writes behind creation, so a hook that waits for one cannot return.
- Verify any plugin with a multi-host client view, shared list/cache, or background refresh under multi-host isolation (two hosts returning overlapping and host-unique items, plus single-host offline or timeout degradation) and open-stability checks (zero duplicate cards, zero cross-host cache clobbering, and zero multi-stage list flicker/jump during initial mount)—single-daemon static screenshots alone are insufficient.
- For any new or changed agent-invoked tool, optional structured parameter, or model-supplied label, prefer host/server-side safe defaults first whenever the system can infer the invariant; when the model must supply semantic intent, ship decision-time discovery wiring (and reconcile competing rules) together and run one paired cold real-model probe on a target harness (natural positive trigger without user-prompt hints + negative abstention control) because unit tests verify plugin plumbing only.

## Direct-to-Main Landing

- Single-owner changes on non-reserved paths may land directly to `main` from an isolated worktree via `byworkflow`'s `land.py` against `.byworkflow/land.json` (single commit with the GitHub noreply author and committer identity). Install root devDependencies (`npm ci --ignore-scripts --no-audit --no-fund`) before running `land.py`; `scripts/check-plugins.mjs` scopes plugin checks to affected plugins (or all plugins on shared/tooling edits) and installs missing or stale plugin devDependencies automatically.
- Direct landing never waives independent review: run independent cross-family review before landing high-risk changes (such as `paseo-smart-router` billing, quota, auth, or cross-host control paths).
- Keep pull requests for changes touching reserved paths (`.github/workflows/`, `.byworkflow/land.json`), overlapping any open or draft PR (`land.py` exits `20` to route to a PR), or submitted by external contributors and bots.
- After landing, wait for `push: main` CI (`check-common`, `check-plugin`, and `publish-registry`) to pass before updating installed host plugins.

## Per-Plugin Static Registry Releases

- Installed daemons track per-plugin commits through the custom static Paseo Registry at `https://byheaven.github.io/plugins/byheaven/<plugin-id>.json` (`paseo plugin install byheaven.github.io/byheaven/<plugin-id>`).
- On every `push` to `main`, after `check-common` and all four `check-plugin` CI jobs pass, `.github/workflows/ci.yml` runs `publish-registry` (`scripts/update-plugin-registry.mjs`):
  - Compares each plugin's `plugins/<plugin-id>` Git subtree hash between its currently published manifest commit and `main` HEAD (catching file moves, deletions, and synced `common/` copies with zero rename blind spots).
  - Advances ONLY manifests whose `plugins/<plugin-id>` subtree actually changed; edits limited to root docs, `docs/`, `.github/`, `scripts/`, or `common/*.test.ts` produce zero registry updates.
  - Verifies live HTTPS `200` responses with `redirect: "error"` before reporting green.
- Never hand-edit `byheaven/byheaven.github.io` manifests during normal releases. Wait for `push: main` CI (`publish-registry`) to pass, then update only the affected plugin ID(s) on target hosts (avoid `--all`, which checks unrelated third-party plugins). When both `paseo-ask-inbox` and `paseo-smart-router` update on the same host, update `paseo-ask-inbox` before `paseo-smart-router`.

## Rollback

- Paseo registry installations reject `--ref` overrides and classify ancestor pins as `installed-newer`. To roll back a broken release, push a forward `git revert` commit to `main`, let `publish-registry` publish the new descendant SHA for the reverted plugin, and run `paseo plugin update <plugin-id> --yes`.
- Before removing and reinstalling any plugin on a host, back up the entire `~/.paseo/plugin-settings/<plugin-id>/` directory (preserving modes) and restore it on disk before `install`, because `paseo plugin remove` deletes `plugin-settings/<plugin-id>` (including non-RPC files such as `renderer.json`) while keeping `plugin-data/<plugin-id>`.
