# Design Canvas

Collaborative HTML artboard canvas for Paseo desktop, web, and mobile apps, originally derived from `961853266hyt/paseo-plugins` (`design-canvas`, MIT) and enhanced for cross-platform touch review, multi-model workflows, and zero repository pollution.

## What it does

- Renders multi-artboard HTML/CSS/JS prototypes side by side on desktop (infinite canvas with zoom, pan, move, inline text editing, live CSS custom-property tweaks, numbered element pin comments, and ZIP export/import).
- Provides a unified mobile touch review stage on iOS, Android, and compact web viewports using Paseo's cross-platform sandboxed `HtmlFrame`: full-screen single-artboard stage with two-finger pinch zoom, one-finger pan, double-tap fit, artboard switcher strip, interactive browse/preview mode by default, one-tap comment pinning with native bottom sheets, cross-model queued send, live Tweaks controls, and one-tap return to the bound agent chat.
- Opens in Paseo's right sidebar (Explorer) by default on desktop while keeping the active agent conversation on the left, with strictly two send choices in both Comments and Tweaks: automatically send to the active left conversation, or click **New chat** (with an optional model / Smart Router selector) to immediately open a blank `paseo/agent` tab in the left pane (on mobile, creating or sending stays on the canvas and shows a one-tap **Open chat** jump).
- Brings a design to you when an agent creates or changes one. On desktop a new design opens once in the right sidebar beside its own chat, without taking the keyboard focus; if you close it, later changes do not bring it back. On a phone, where the canvas would cover the chat, a preview card appears at the end of the chat instead, and a tap opens it full screen.
- Keeps one design per project. Every chat and Git worktree of a project works on the same design, and the newest edit is the current one. When two computers changed a design at the same time, the later edit wins and the other one moves to the history, where it can be restored. Replaced versions are kept as long as the design is, and go to the trash with it.
- Sends comments and tweak requests using queued delivery (`activeTurnBehavior: "queue"`) with a stable `messageId` so running turns are not interrupted and double-clicks do not duplicate prompts.
- Organizes the sidebar **Design** home screen across all online connected hosts into one unified, deduplicated view by canonical project with project filter chips, **Live Designs** and **New Designs** subsections (auto-detected from Living Design metadata with manual per-card recategorization), Pin-to-top, and Archive/Unarchive with an **Archived** view. A design that exists on several hosts, in several worktrees or on GitHub is one card showing its newest version. The list appears at once from what each host reported last, and updates in the background as hosts answer; a host that is offline keeps its cards, dimmed, with the reason. Every card opens straight into the canvas: a design whose workspace is still there opens in it, and a design whose workspace was archived or removed opens in a fresh one with a chat ready.
- Syncs Pin, Archive, and Live/New categorization across devices via an isolated `catalog/home.json` file on each authorized repository's orphan `design-canvas` branch (merged with per-field logical timestamps and tombstones, keeping `designs/<slug>/` content digests untouched; projects without GitHub sync store organization state locally under `<PASEO_HOME>/design-canvas/home-catalog.json`).
- Lists designs from authorized repositories' `design-canvas` branches next to local ones, and downloads the ones missing on a host in the background when GitHub sync is automatic, or when you open one.
- Stores new designs outside your Git working trees by default (`<PASEO_HOME>/design-canvas/<project-key>/`) so product repositories and existing `design/` folders stay untouched, while still reading legacy `<workspace>/design/canvas.json` directories when present.
- Syncs portable open-format design bundles (`designs/<slug>/`, including `design.json`, HTML artboards, local assets, `comments.json`, `tweaks.json`/`tweaks.css`, and referenced shared files) to an isolated orphan `design-canvas` branch in the workspace's GitHub repository using safe 3-way content-digest comparison (`B / L / R`) through a separate bare transport repo under `<PASEO_HOME>/design-canvas-sync/` (zero mutation of your business working tree, index, or worktrees; fail-closed public-repository protection unless explicitly allowlisted).
- Publishes one in-place updated PR Decision Card comment per pull request with immutable commit-pinned 1x PNG previews (`snapshots/<slug>/`, capped at 6 artboards / 4 MB per publish with hash reuse) and a collapsible resolved-comment decision trail.
- Keeps designs in step with the product code (opt-in Living Design, `living` in `design.json`). Opening a canvas compares the watched code with Git and calls no model. When something changed, one bar says so with a single **Sync** button. Sync fetches the latest upstream code, updates the affected HTML artboards with a lightweight model and installs the result with **Undo**, and launches an isolated background non-Opus sync session on the host to recapture affected screenshot artboards without interrupting the left design chat or replacing screenshots with HTML (with a direct bar link to inspect or take over the recapture session, or rerun it if stopped). Each artboard follows its own code: when a design lists one set of paths for everything, the plugin works out which paths belong to which artboard. Artboards with open comments, artboards you edit while an update runs, and designs with a GitHub sync conflict are left alone until you settle them. Agents can read and update tracking with `design_list`, `design_read` and `design_set_living`.
- Exports individual artboards as 2x Retina PNG screenshots (or all artboards as a PNG archive) through a sanitized loopback page with an HTTP Content Security Policy.
- Accepts local raster image (PNG, JPEG, WebP, GIF) drag-and-drop and clipboard paste onto artboards on desktop/web, validating MIME type, magic bytes, and pixel dimensions before saving under `assets/` and inserting or replacing an `<img>` element with conflict checks and undo support.

## Setup and settings

Requires Paseo `>=0.20.0` (app `>=0.19.2`; native mobile canvas rendering uses Paseo's `HtmlFrame` component introduced in `0.22.0` and displays an upgrade notice on older mobile builds). PNG export, PR Decision Card previews, and native cover thumbnail snapshots use sandboxed headless Chrome or Chromium by default. Hosts that manage browser sessions can configure a trusted PNG renderer instead. GitHub branch sync and PR Decision Cards require `git` and an authenticated `gh` CLI on the daemon host.

Host settings live under **Settings > Plugins > Design Canvas**:

- **Storage mode**: `external` (default, under `<PASEO_HOME>/design-canvas`) or `workspace` (`<workspace>/design`).
- **External root**: optional custom directory on the daemon host when using external storage.
- **Default placement**: `explorer` (right sidebar, default), `beside` (right split pane), or `workspace` (main tab).
- **PNG export scale**: `2` (Retina, default) or `1`.
- **GitHub branch sync**: `auto-private` (automatic for verified private GitHub repos, default), `manual` (explicit sync/publish only), or `off` (local only).
- **Allowed public repositories**: explicit comma-separated `owner/repo` opt-in allowlist (empty by default so public repositories stay local-only).
- **Follow product code**: `on` (default) or `off`.
- **Model used by Sync**: `auto` (default, uses Smart Router Mechanical when available) or a specific lightweight model. Applies uniformly to both HTML incremental refreshes and isolated screenshot recapture sessions; the Design route, default alias, and all Opus models are strictly excluded.

## Optional host PNG renderer

On a POSIX daemon, create `~/.paseo/plugin-settings/paseo-design-canvas/renderer.json` in the daemon user's home with mode `0600`. This setting applies to all workspaces and takes precedence over browser detection and overrides. The plugin ignores `PASEO_HOME` for this setting. The file must belong to the daemon user and have no symbolic or hard links. Keep its parent directories protected from writes by other users.

```json
{ "executable": "/absolute/path/to/render-png" }
```

Choose a trusted executable outside project storage. Use its real absolute path, owned by the daemon user or root and protected from writes by others. The plugin runs it directly from the daemon user's home with only `HOME` and `PATH=/usr/bin:/bin` in the environment. The four arguments are the temporary loopback URL, CSS viewport width, CSS viewport height and device scale factor. Render that URL in an isolated browser context, respect the response CSP, block outside network requests and keep browser protections enabled. Write only the PNG bytes at the requested scale to standard output.

An invalid setting or a renderer failure stops that export. The plugin never retries with a separate browser. Existing covers remain readable and Design Home uses a metadata card when a new cover cannot be rendered. Remove the setting to restore default browser discovery.

## Capabilities, data, and limits

- Reads the optional host renderer configuration. Stores design data in the configured design storage directory (or legacy `<workspace>/design/` when initialized with `canvas.json`), `<PASEO_HOME>/design-canvas/home-catalog.json` (local organization mirror) and `<PASEO_HOME>/design-canvas/repo-auth-cache.json` (verified repository read authorization cache), cached cover thumbnails under `<PASEO_HOME>/design-canvas-cache/covers/`, isolated bare Git transport repos under `<PASEO_HOME>/design-canvas-sync/`, and Living Design staging folders (with the artboards replaced by the last update, for Undo) under `<PASEO_HOME>/design-canvas-candidates/`, enforcing symlink-safe path containment on macOS and Linux.
- Registers eight agent tools (`design_create`, `design_list`, `design_read`, `design_resolve_comments`, `design_set_tweaks`, `design_sync`, `design_publish_pr`, `design_set_living`) on interactive non-background sessions whose workspace uses the canvas or carries the `design-canvas/enabled` label, and attaches only least-privilege scoped `design_read` + `design_commit_recapture` tools on host-managed standalone screenshot recapture sessions.
- Artboards render in opaque-origin sandboxed frames with an offline Content Security Policy; PNG exports and cover snapshots strip scripts and disable network access.
- Communicates with GitHub (`git` and `gh` CLI using the host's existing authentication; no credentials stored) only when GitHub sync or PR publishing is enabled and the repository passes the fail-closed visibility policy; sends no telemetry.
