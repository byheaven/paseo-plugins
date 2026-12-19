# Design Canvas

Collaborative HTML artboard canvas for Paseo desktop, web, and mobile apps, originally derived from `961853266hyt/paseo-plugins` (`design-canvas`, MIT) and enhanced for cross-platform touch review, multi-model workflows, and zero repository pollution.

## What it does

- Renders multi-artboard HTML/CSS/JS prototypes side by side on desktop (infinite canvas with zoom, pan, move, inline text editing, live CSS custom-property tweaks, numbered element pin comments, and ZIP export/import).
- Provides a unified mobile touch review stage on iOS, Android, and compact web viewports using Paseo's cross-platform sandboxed `HtmlFrame`: full-screen single-artboard stage with two-finger pinch zoom, one-finger pan, double-tap fit, artboard switcher strip, interactive browse/preview mode by default, one-tap comment pinning with native bottom sheets, cross-model queued send, live Tweaks controls, and one-tap return to the bound agent chat.
- Opens in Paseo's right sidebar (Explorer) by default on desktop while keeping the active agent conversation on the left, automatically routing sent comments to the active conversation or any live agent chosen in the workspace target picker.
- Sends comments and tweak requests using queued delivery (`activeTurnBehavior: "queue"`) with a stable `messageId` so running turns are not interrupted and double-clicks do not duplicate prompts.
- Keeps the sidebar **Design** home screen as a focused gallery of historical designs across projects (with cached cover thumbnails on native mobile and archived-session restore/resume); new designs start naturally inside any agent conversation or via `/canvas`.
- Stores new designs outside your Git working trees by default (`<PASEO_HOME>/design-canvas/<workspace-key>/`) so product repositories and existing `design/` folders stay untouched, while still reading legacy `<workspace>/design/canvas.json` directories when present.
- Exports individual artboards as 2x Retina PNG screenshots (or all artboards as a PNG archive) using sandboxed headless Chrome over a single-shot loopback HTTP CSP server (`script-src 'none'`, DNS blocked).
- Accepts local raster image (PNG, JPEG, WebP, GIF) drag-and-drop and clipboard paste onto artboards on desktop/web, validating MIME type, magic bytes, and pixel dimensions before saving under `assets/` and inserting or replacing an `<img>` element with conflict checks and undo support.

## Setup and settings

Requires Paseo `>=0.20.0` (app `>=0.19.2`; native mobile canvas rendering uses Paseo's `HtmlFrame` component introduced in `0.22.0` and displays an upgrade notice on older mobile builds). PNG export and native cover thumbnail snapshots require Chrome or Chromium on the daemon host (native Design Home falls back to metadata cover cards when Chrome is unavailable).

Host settings live under **Settings > Plugins > Design Canvas**:

- **Storage mode**: `external` (default, under `<PASEO_HOME>/design-canvas`) or `workspace` (`<workspace>/design`).
- **External root**: optional custom directory on the daemon host when using external storage.
- **Default placement**: `explorer` (right sidebar, default), `beside` (right split pane), or `workspace` (main tab).
- **PNG export scale**: `2` (Retina, default) or `1`.

## Capabilities, data, and limits

- Reads and writes only within the configured design storage directory (or legacy `<workspace>/design/` when initialized with `canvas.json`), and stores cached cover thumbnails under `<PASEO_HOME>/design-canvas-cache/covers/`, enforcing symlink-safe path containment on macOS and Linux.
- Registers five agent tools (`design_create`, `design_list`, `design_read`, `design_resolve_comments`, `design_set_tweaks`) on interactive sessions whose workspace uses the canvas or carries the `design-canvas/enabled` label.
- Artboards render in opaque-origin sandboxed frames with an offline Content Security Policy; PNG exports and cover snapshots strip scripts and disable network access.
- Archived-session restore uses the local daemon loopback Unix IPC only after verifying that the target agent belongs to the design's workspace.
- Sends no telemetry or external network requests.
