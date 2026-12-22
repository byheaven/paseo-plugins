import type { PluginHostProps } from "@getpaseo/plugin/client";
import { COMMENT_CURSOR } from "./cursors";

export type ThemeColors = PluginHostProps["theme"]["colors"];

/** Theme colors as CSS variables on the canvas root, so a theme switch restyles without a rebuild. */
export function applyTheme(root: HTMLElement, colors: ThemeColors): void {
  const vars: Record<string, string> = {
    "--dc-bg": colors.surface0,
    "--dc-surface": colors.surface1,
    "--dc-surface2": colors.surface2,
    "--dc-border": colors.border,
    "--dc-fg": colors.foreground,
    "--dc-muted": colors.foregroundMuted,
    "--dc-accent": colors.accent,
    "--dc-accent-fg": colors.accentForeground,
    "--dc-success": colors.statusSuccess,
    "--dc-warning": colors.statusWarning,
    "--dc-danger": colors.statusDanger,
  };
  for (const [name, value] of Object.entries(vars)) root.style.setProperty(name, value);
}

export const CANVAS_CSS = `
.dc-root { position: absolute; inset: 0; display: flex; flex-direction: column; background: var(--dc-bg); color: var(--dc-fg);
  font: 13px/1.4 system-ui, -apple-system, "Segoe UI", sans-serif; overflow: hidden; outline: none; }
.dc-root * { box-sizing: border-box; }
.dc-root button { font: inherit; color: inherit; }
.dc-toolbar { display: flex; align-items: center; gap: 6px; padding: 6px 8px; border-bottom: 1px solid var(--dc-border);
  background: var(--dc-surface); flex: none; min-height: 42px; flex-wrap: wrap; }
.dc-sep { width: 1px; align-self: stretch; margin: 4px 2px; background: var(--dc-border); }
.dc-spacer { flex: 1; }
.dc-btn { display: inline-flex; align-items: center; gap: 6px; height: 28px; padding: 0 10px; border-radius: 6px;
  border: 1px solid transparent; background: transparent; cursor: pointer; white-space: nowrap; }
.dc-btn:hover:not(:disabled) { background: var(--dc-surface2); }
.dc-btn:disabled { opacity: .5; cursor: default; }
.dc-btn.dc-on { background: var(--dc-surface2); border-color: var(--dc-border); }
.dc-btn.dc-primary { background: var(--dc-accent); color: var(--dc-accent-fg); }
.dc-btn.dc-primary:hover:not(:disabled) { background: var(--dc-accent); filter: brightness(1.08); }
.dc-btn.dc-icon { width: 28px; padding: 0; justify-content: center; }
.dc-btn[data-tip] { position: relative; }
.dc-btn[data-tip]::after { content: attr(data-tip); position: absolute; top: calc(100% + 6px); left: 50%; transform: translateX(-50%);
  padding: 4px 8px; border-radius: 6px; background: var(--dc-fg); color: var(--dc-bg); font-size: 12px; font-weight: 500; line-height: 16px;
  white-space: nowrap; pointer-events: none; opacity: 0; transition: opacity 0.08s; z-index: 40; box-shadow: 0 4px 12px rgba(0,0,0,.2); }
.dc-btn[data-tip][data-key]::after { content: attr(data-tip) "\\00a0\\00a0\\00a0" attr(data-key); }
.dc-btn[data-tip]:hover::after, .dc-btn[data-tip]:focus-visible::after { opacity: 1; transition-delay: 0.4s; }
.dc-popover .dc-btn[data-tip]::after { left: auto; right: 0; transform: none; }
.dc-btn svg { width: 15px; height: 15px; flex: none; }
.dc-picker { display: inline-flex; align-items: center; gap: 6px; height: 28px; max-width: 280px; padding: 0 7px 0 10px; border-radius: 6px;
  border: 1px solid var(--dc-border); background: var(--dc-bg); color: var(--dc-fg); font: inherit; cursor: pointer; }
.dc-picker:hover, .dc-picker.dc-on { background: var(--dc-surface2); }
.dc-picker[hidden] { display: none; }
.dc-picker-label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 500; }
.dc-picker svg { width: 14px; height: 14px; flex: none; color: var(--dc-muted); }
.dc-menu { position: absolute; z-index: 25; min-width: 280px; max-width: 390px; max-height: 68%; overflow: auto; padding: 4px; border-radius: 10px;
  background: var(--dc-surface); border: 1px solid var(--dc-border); box-shadow: 0 12px 32px rgba(0,0,0,.18); }
.dc-menu-search-wrap { position: sticky; top: -4px; z-index: 2; padding: 4px 4px 6px; margin: -4px -4px 4px; background: var(--dc-surface); border-bottom: 1px solid var(--dc-border); }
.dc-menu-search { width: 100%; height: 28px; padding: 0 8px; border-radius: 6px; border: 1px solid var(--dc-border); background: var(--dc-bg); color: var(--dc-fg); font: inherit; font-size: 12px; outline: none; }
.dc-menu-search:focus { border-color: var(--dc-accent); }
.dc-menu-group { padding: 6px 8px 3px; font-size: 10.5px; font-weight: 600; color: var(--dc-muted); letter-spacing: 0.03em; display: flex; align-items: center; justify-content: space-between; gap: 6px; }
.dc-menu-pill { flex: none; padding: 1px 6px; border-radius: 99px; font-size: 10.5px; font-weight: 500; color: var(--dc-muted); background: var(--dc-surface2); border: 1px solid var(--dc-border); max-width: 112px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dc-menu-pill.dc-pill-remote { color: var(--dc-accent); border-color: color-mix(in srgb, var(--dc-accent) 40%, transparent); background: color-mix(in srgb, var(--dc-accent) 10%, var(--dc-bg)); }
.dc-menu-empty { padding: 12px 10px; font-size: 12px; color: var(--dc-muted); text-align: center; }
.dc-sibling-bar { display: flex; align-items: center; gap: 8px; padding: 6px 12px; border-bottom: 1px solid var(--dc-border);
  background: color-mix(in srgb, var(--dc-accent) 8%, var(--dc-surface)); font-size: 12px; }
.dc-sibling-bar[hidden] { display: none; }
.dc-sibling-bar-text { flex: 1; min-width: 140px; color: var(--dc-fg); }
.dc-region-chip { display: inline-flex; align-items: center; padding: 1px 6px; border-radius: 99px; font-size: 10.5px; font-weight: 500;
  color: var(--dc-accent); background: color-mix(in srgb, var(--dc-accent) 12%, var(--dc-bg)); border: 1px solid color-mix(in srgb, var(--dc-accent) 32%, transparent); }
/* One grid for every row: 4px menu padding, 8px row inset, a 16px icon column, 8px gap, then the name. */
.dc-menu-item { position: relative; display: flex; align-items: center; height: 32px; border-radius: 6px; }
.dc-menu-item:hover, .dc-menu-item:focus-within { background: var(--dc-surface2); }
.dc-menu-pick { flex: 1; min-width: 0; height: 32px; display: flex; align-items: center; gap: 8px; padding: 0 8px; border: 0; border-radius: 6px;
  background: transparent; color: inherit; font: inherit; text-align: left; cursor: pointer; outline: none; }
.dc-menu-pick:focus-visible { box-shadow: inset 0 0 0 1.5px var(--dc-accent); }
.dc-menu-icon { width: 16px; height: 16px; flex: none; display: grid; place-items: center; color: var(--dc-muted); }
.dc-current .dc-menu-icon { color: var(--dc-accent); }
.dc-menu-icon svg { width: 16px; height: 16px; display: block; }
.dc-menu-title { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dc-current .dc-menu-title { font-weight: 600; }
.dc-menu-actions { display: flex; gap: 2px; margin-right: 4px; opacity: 0; }
.dc-menu-item:hover .dc-menu-actions, .dc-menu-item:focus-within .dc-menu-actions, .dc-menu-item.dc-open .dc-menu-actions { opacity: 1; }
.dc-menu-item.dc-open { background: var(--dc-surface2); }
.dc-menu-item.dc-open .dc-more { background: var(--dc-border); color: var(--dc-fg); }
.dc-menu-item.dc-open .dc-more::after { opacity: 0; }
.dc-menu.dc-row-menu { min-width: 168px; z-index: 26; }
.dc-menu-danger .dc-menu-pick, .dc-menu-danger .dc-menu-icon { color: var(--dc-danger); }
.dc-btn.dc-act { width: 24px; height: 24px; color: var(--dc-muted); }
.dc-btn.dc-act svg { width: 14px; height: 14px; }
.dc-btn.dc-act:hover:not(:disabled) { background: var(--dc-border); color: var(--dc-fg); }
.dc-btn.dc-act-danger:hover:not(:disabled) { color: var(--dc-danger); }
.dc-menu .dc-btn[data-tip]::after { left: auto; right: 0; transform: none; }
/* Renaming: the field starts where the name was. */
.dc-menu-item.dc-renaming { gap: 8px; padding: 0 8px; background: var(--dc-surface2); }
.dc-menu-field { flex: 1; min-width: 0; height: 24px; margin: 0 -6px; padding: 0 5px; border: 1px solid var(--dc-accent); border-radius: 5px;
  background: var(--dc-bg); color: var(--dc-fg); font: inherit; font-weight: 600; outline: none;
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--dc-accent) 18%, transparent); }
/* Deleting: the row asks. */
.dc-menu-item.dc-asking { gap: 8px; padding: 0 4px 0 8px; background: color-mix(in srgb, var(--dc-danger) 10%, var(--dc-surface)); }
.dc-asking .dc-menu-icon, .dc-asking .dc-menu-title { color: var(--dc-danger); }
.dc-btn.dc-mini { height: 24px; padding: 0 8px; font-size: 12px; color: var(--dc-muted); }
.dc-btn.dc-mini:hover:not(:disabled) { background: color-mix(in srgb, var(--dc-fg) 8%, transparent); color: var(--dc-fg); }
.dc-btn.dc-mini-danger { background: var(--dc-danger); color: #fff; font-weight: 600; }
.dc-btn.dc-mini-danger:hover:not(:disabled) { background: var(--dc-danger); color: #fff; filter: brightness(1.08); }
.dc-menu-sep { height: 1px; margin: 4px 8px; background: var(--dc-border); }
.dc-menu-new { color: var(--dc-fg); }
.dc-btn.dc-danger { background: var(--dc-danger); color: #fff; }
.dc-btn.dc-danger:hover:not(:disabled) { background: var(--dc-danger); filter: brightness(1.08); }
.dc-board-label .dc-count { display: inline-grid; place-items: center; min-width: 17px; height: 17px; padding: 0 5px; border-radius: 9px;
  background: #0d99ff; color: #fff; font-size: 10.5px; font-weight: 700; line-height: 1; opacity: 0; transform: scale(.6); transition: opacity .14s, transform .14s; }
.dc-board-label .dc-count.dc-on { opacity: 1; transform: none; }
.dc-select { height: 28px; max-width: 260px; padding: 0 8px; border-radius: 6px; border: 1px solid var(--dc-border);
  background: var(--dc-bg); color: var(--dc-fg); font: inherit; }
.dc-zoom { min-width: 48px; text-align: center; font-variant-numeric: tabular-nums; color: var(--dc-muted); }
.dc-status { display: inline-flex; align-items: center; gap: 6px; color: var(--dc-muted); white-space: nowrap; }
.dc-dot { width: 8px; height: 8px; border-radius: 4px; background: var(--dc-accent); animation: dc-pulse 1.2s ease-in-out infinite; }
@keyframes dc-pulse { 50% { opacity: .3; } }
.dc-body { position: relative; flex: 1; display: flex; min-height: 0; }
.dc-root.dc-narrow .dc-body { flex-direction: column; }
.dc-viewport { position: relative; flex: 1; overflow: hidden; cursor: default; touch-action: none;
  background-color: var(--dc-bg);
  background-image: radial-gradient(circle, color-mix(in srgb, var(--dc-muted) 28%, transparent) 1px, transparent 1px);
  background-size: 20px 20px; }
.dc-root[data-mode="comment"] .dc-viewport { cursor: ${COMMENT_CURSOR}; }
.dc-viewport.dc-grab { cursor: grab; }
.dc-viewport.dc-grabbing { cursor: grabbing; }
.dc-world { position: absolute; left: 0; top: 0; transform-origin: 0 0; }
.dc-world.dc-panning iframe { pointer-events: none; }
.dc-board { position: absolute; }
.dc-board-label { position: absolute; left: 0; bottom: 100%; white-space: nowrap; color: var(--dc-muted);
  transform-origin: 0 100%; padding-bottom: 6px; display: flex; gap: 8px; align-items: baseline; cursor: pointer;
  overflow: hidden; }
.dc-board-label b { color: var(--dc-fg); font-weight: 600; min-width: 0; flex-shrink: 1; overflow: hidden; text-overflow: ellipsis; }
.dc-board-label-compact > span:not(.dc-count), .dc-board-label-compact .dc-board-export { display: none; }
.dc-board-frame { display: block; border: 0; background: #fff; box-shadow: 0 1px 2px rgba(0,0,0,.12), 0 8px 24px rgba(0,0,0,.10);
  border-radius: 2px; }
.dc-root[data-mode="move"] .dc-board-label { cursor: move; }
.dc-root[data-mode="hand"] .dc-board-label { cursor: grab; }
.dc-board.dc-focus .dc-board-frame { outline: 2px solid var(--dc-accent); outline-offset: 2px; }
.dc-board-error { position: absolute; inset: 0; display: grid; place-items: center; padding: 24px; text-align: center;
  background: var(--dc-surface); color: var(--dc-danger); border: 1px dashed var(--dc-border); font-size: 14px; }
.dc-banner { margin: 8px; padding: 8px 12px; border-radius: 6px; background: color-mix(in srgb, var(--dc-danger) 14%, var(--dc-surface));
  color: var(--dc-fg); border: 1px solid color-mix(in srgb, var(--dc-danger) 40%, transparent); position: absolute; left: 0; right: 0; top: 0; z-index: 3; }
.dc-sync-bar { display: flex; align-items: center; gap: 6px; padding: 4px 8px 4px 12px; min-height: 34px; border-bottom: 1px solid var(--dc-border);
  background: var(--dc-surface); font-size: 12px; flex-wrap: wrap; flex: none; }
.dc-sync-bar[hidden] { display: none; }
.dc-sync-bar.dc-sync-conflict { background: color-mix(in srgb, var(--dc-danger) 12%, var(--dc-surface)); }
.dc-sync-bar-text { flex: 1; min-width: 160px; color: var(--dc-fg); }
.dc-sync-bar[data-living] .dc-sync-bar-text { display: flex; align-items: center; gap: 8px; }
.dc-btn.dc-bar-btn { height: 24px; padding: 0 9px; font-size: 12px; }
.dc-btn.dc-outline { border-color: var(--dc-border); }
.dc-living-dot { flex: none; width: 7px; height: 7px; border-radius: 4px; background: var(--dc-warning); }
.dc-sync-bar .dc-dot { flex: none; }
.dc-sync-pill { display: inline-flex; align-items: center; gap: 5px; height: 24px; padding: 0 8px; border-radius: 999px;
  border: 1px solid var(--dc-border); background: var(--dc-bg); color: var(--dc-muted); font-size: 11px; cursor: pointer; white-space: nowrap; }
.dc-sync-pill svg { width: 13px; height: 13px; flex: none; }
.dc-sync-pill:hover { color: var(--dc-fg); border-color: var(--dc-accent); }
.dc-sync-pill[hidden] { display: none; }
.dc-sync-pill.dc-sync-danger { color: var(--dc-danger); border-color: color-mix(in srgb, var(--dc-danger) 50%, transparent); }
.dc-living-pill.dc-on { color: var(--dc-fg); border-color: var(--dc-accent); background: color-mix(in srgb, var(--dc-accent) 10%, var(--dc-bg)); }
.dc-living-ok-dot { flex: none; width: 6px; height: 6px; border-radius: 3px; background: var(--dc-success); }
.dc-empty { position: absolute; inset: 0; display: grid; place-items: center; padding: 24px; z-index: 2; }
.dc-card { width: min(520px, 100%); padding: 20px; border-radius: 10px; background: var(--dc-surface); border: 1px solid var(--dc-border);
  box-shadow: 0 12px 32px rgba(0,0,0,.18); }
.dc-card h2 { margin: 0 0 6px; font-size: 16px; }
.dc-card p { margin: 0 0 12px; color: var(--dc-muted); }
.dc-textarea { width: 100%; min-height: 96px; resize: vertical; padding: 8px 10px; border-radius: 6px; border: 1px solid var(--dc-border);
  background: var(--dc-bg); color: var(--dc-fg); font: inherit; outline: none; }
.dc-textarea:focus { border-color: var(--dc-accent); }
.dc-row { display: flex; gap: 8px; justify-content: flex-end; align-items: center; margin-top: 10px; }
.dc-hint { color: var(--dc-muted); font-size: 12px; margin-right: auto; }
.dc-modal { position: absolute; inset: 0; z-index: 20; display: grid; place-items: center; background: rgba(0,0,0,.35); padding: 24px; }
.dc-popover { position: absolute; z-index: 10; width: 300px; padding: 10px; border-radius: 8px; background: var(--dc-surface);
  border: 1px solid var(--dc-border); box-shadow: 0 10px 28px rgba(0,0,0,.22); }
.dc-popover .dc-textarea { min-height: 72px; }
.dc-popover-head { display: flex; gap: 6px; align-items: center; margin-bottom: 6px; color: var(--dc-muted); font-size: 12px; }
.dc-popover-head b { color: var(--dc-fg); }
.dc-popover-body { white-space: pre-wrap; margin: 4px 0 8px; }
.dc-resolution { margin: 0 0 8px; padding: 6px 8px; border-radius: 6px; background: color-mix(in srgb, var(--dc-success) 12%, var(--dc-bg));
  font-size: 12px; }
.dc-side { width: 320px; flex: none; border-left: 1px solid var(--dc-border); background: var(--dc-surface); display: flex; flex-direction: column; min-height: 0; }
.dc-root.dc-narrow .dc-side { width: 100%; height: min(360px, 46%); border-left: 0; border-top: 1px solid var(--dc-border);
  box-shadow: 0 -8px 24px rgba(0,0,0,.18); }
.dc-side[hidden] { display: none; }
.dc-side-head { display: flex; align-items: center; gap: 2px; height: 44px; padding: 0 8px 0 6px; border-bottom: 1px solid var(--dc-border); }
.dc-side-head .dc-tab { display: inline-flex; align-items: center; gap: 6px; height: 30px; padding: 0 8px; border: 0; background: transparent;
  color: var(--dc-muted); font-size: 14px; cursor: pointer; white-space: nowrap; }
.dc-side-head .dc-tab:hover, .dc-side-head .dc-tab.dc-on { color: var(--dc-fg); }
.dc-tab .dc-badge { min-width: 16px; height: 16px; padding: 0 4px; border-radius: 8px; font-size: 10px; line-height: 16px; }
.dc-pane-bar { display: flex; justify-content: flex-end; padding: 8px 14px 0; }
.dc-side-head .dc-icon { color: var(--dc-muted); }
.dc-side-head .dc-icon:hover { color: var(--dc-fg); }
.dc-badge { min-width: 18px; height: 18px; padding: 0 5px; border-radius: 9px; background: var(--dc-accent); color: var(--dc-accent-fg);
  font-size: 11px; font-weight: 600; line-height: 18px; text-align: center; }
.dc-badge[hidden] { display: none; }
.dc-pane { flex: 1; display: flex; flex-direction: column; min-height: 0; }
.dc-pane[hidden] { display: none; }
.dc-side-list { flex: 1; overflow: auto; padding: 6px; }
.dc-side-list.dc-tweaks { padding: 4px 12px; }
.dc-tree { padding: 4px 6px; }
.dc-tree-row { display: flex; align-items: center; gap: 4px; height: 26px; padding-right: 8px; border-radius: 5px; white-space: nowrap; cursor: default; }
.dc-tree-row:hover { background: var(--dc-surface2); }
.dc-tree-row.dc-on { background: color-mix(in srgb, var(--dc-accent) 24%, transparent); }
.dc-tree-board { font-weight: 600; }
.dc-tree-fold { flex: none; width: 16px; height: 16px; padding: 0; border: 0; background: transparent; color: var(--dc-muted);
  display: inline-flex; align-items: center; justify-content: center; cursor: pointer; }
.dc-tree-fold:disabled { cursor: default; }
.dc-tree-fold svg { width: 12px; height: 12px; transition: transform .1s; }
.dc-tree-fold.dc-folded svg { transform: rotate(-90deg); }
.dc-tree-name { overflow: hidden; text-overflow: ellipsis; }
.dc-tree-tag { color: var(--dc-muted); font-size: 11px; font-weight: 400; }
.dc-props { flex: none; max-height: 45%; overflow: auto; padding: 12px 14px; border-top: 1px solid var(--dc-border); }
.dc-props[hidden] { display: none; }
.dc-props-head { display: flex; align-items: baseline; gap: 6px; margin-bottom: 10px; font-weight: 600; }
.dc-props-grid { display: grid; grid-template-columns: 76px 1fr; gap: 7px 8px; font-size: 12px; }
.dc-props-label { color: var(--dc-muted); }
.dc-props-value { display: flex; align-items: center; gap: 6px; min-width: 0; overflow-wrap: anywhere; user-select: text;
  font-variant-numeric: tabular-nums; }
.dc-swatch { flex: none; width: 12px; height: 12px; border-radius: 3px; border: 1px solid var(--dc-border); }
.dc-tweak { position: relative; margin: 0 -8px; padding: 10px 8px; border-radius: 8px; transition: background .12s, box-shadow .12s; }
.dc-tweak + .dc-tweak::before { content: ""; position: absolute; left: 8px; right: 8px; top: 0; border-top: 1px solid var(--dc-border); }
.dc-tweak:hover, .dc-tweak.dc-linked { background: var(--dc-bg); box-shadow: 0 0 0 1px var(--dc-border); }
.dc-tweak.dc-linked { box-shadow: 0 0 0 1.5px #0d99ff; }
.dc-tweak:hover::before, .dc-tweak:hover + .dc-tweak::before, .dc-tweak.dc-linked::before, .dc-tweak.dc-linked + .dc-tweak::before { opacity: 0; }
.dc-tweak-uses { display: flex; align-items: center; gap: 6px; margin-top: 7px; font-size: 12px; color: var(--dc-muted); }
.dc-tweak-uses:empty { display: none; }
.dc-tweak-uses::before { content: ""; width: 7px; height: 7px; flex: none; border-radius: 2px; border: 1.5px solid #0d99ff; background: rgba(13,153,255,.12); }
.dc-tweak-head { display: flex; align-items: center; gap: 8px; margin-bottom: 8px; min-height: 18px; }
.dc-tweak-name { flex: 1; font-weight: 500; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dc-tweak.dc-changed .dc-tweak-name::after { content: ""; display: inline-block; width: 6px; height: 6px; margin-left: 6px;
  border-radius: 3px; background: var(--dc-accent); vertical-align: middle; }
.dc-tweak-value { color: var(--dc-muted); font-size: 12px; font-variant-numeric: tabular-nums; }
.dc-range { display: block; width: 100%; margin: 0; accent-color: var(--dc-accent); cursor: pointer; }
.dc-tweak-color { display: flex; gap: 8px; align-items: center; }
.dc-tweak-color input[type="color"] { width: 32px; height: 28px; padding: 2px; flex: none; border: 1px solid var(--dc-border);
  border-radius: 6px; background: var(--dc-bg); cursor: pointer; }
.dc-input { flex: 1; min-width: 0; height: 28px; padding: 0 8px; border-radius: 6px; border: 1px solid var(--dc-border);
  background: var(--dc-bg); color: var(--dc-fg); font: 12px ui-monospace, SFMono-Regular, Menlo, monospace; outline: none; }
.dc-input:focus { border-color: var(--dc-accent); }
.dc-tweak .dc-select { width: 100%; max-width: none; }
.dc-segments { display: flex; gap: 2px; padding: 2px; border-radius: 7px; border: 1px solid var(--dc-border); background: var(--dc-bg); }
.dc-segment { flex: 1; min-width: 0; height: 24px; padding: 0 6px; border: 0; border-radius: 5px; background: transparent;
  color: var(--dc-muted); font-size: 12px; cursor: pointer; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.dc-segment:hover { color: var(--dc-fg); }
.dc-segment.dc-on { background: var(--dc-surface2); color: var(--dc-fg); box-shadow: 0 1px 2px rgba(0,0,0,.12); }
.dc-switch { position: relative; flex: none; width: 30px; height: 18px; cursor: pointer; }
.dc-switch input { position: absolute; inset: 0; margin: 0; opacity: 0; cursor: pointer; }
.dc-switch span { position: absolute; inset: 0; border-radius: 9px; background: var(--dc-border); transition: background .12s; pointer-events: none; }
.dc-switch span::after { content: ""; position: absolute; left: 2px; top: 2px; width: 14px; height: 14px; border-radius: 7px;
  background: #fff; box-shadow: 0 1px 2px rgba(0,0,0,.25); transition: transform .12s; }
.dc-switch input:checked + span { background: var(--dc-accent); }
.dc-switch input:checked + span::after { transform: translateX(12px); }
.dc-switch input:focus-visible + span { outline: 2px solid var(--dc-accent); outline-offset: 2px; }
.dc-tweak-warn { margin-top: 6px; font-size: 12px; color: var(--dc-warning); }
.dc-row.dc-tweak-actions { margin-top: 0; }
.dc-tweak-actions[hidden] { display: none; }
.dc-tweak-actions .dc-btn { flex: 1; justify-content: center; border-color: var(--dc-border); }
.dc-side-section { margin: 10px 6px 4px; font-size: 11px; text-transform: uppercase; letter-spacing: .04em; color: var(--dc-muted); }
.dc-item { padding: 8px 10px; border-radius: 6px; cursor: pointer; border: 1px solid transparent; }
.dc-item:hover { background: var(--dc-surface2); }
.dc-item.dc-on { border-color: var(--dc-accent); }
.dc-item-head { display: flex; gap: 6px; align-items: center; font-size: 12px; color: var(--dc-muted); }
.dc-num { display: inline-grid; place-items: center; min-width: 20px; height: 20px; padding: 0 5px; border-radius: 10px 10px 10px 2px;
  color: #fff; font-weight: 600; font-size: 11px; }
.dc-num.pending { background: #d97757; } .dc-num.sent { background: #3b82f6; } .dc-num.resolved { background: #16a34a; }
.dc-item-body { margin-top: 4px; white-space: pre-wrap; overflow-wrap: anywhere; }
.dc-item-meta { margin-top: 2px; font-size: 12px; color: var(--dc-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dc-side-foot { padding: 10px; border-top: 1px solid var(--dc-border); display: flex; flex-direction: column; gap: 6px; }
.dc-side-foot .dc-btn { justify-content: center; }
.dc-side-foot .dc-btn span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dc-check { display: flex; gap: 6px; align-items: center; color: var(--dc-muted); font-size: 12px; cursor: pointer; }
.dc-toast { position: absolute; left: 50%; top: 52px; transform: translateX(-50%); z-index: 30; padding: 7px 14px; border-radius: 8px;
  background: var(--dc-fg); color: var(--dc-bg); box-shadow: 0 6px 18px rgba(0,0,0,.25); max-width: 86%; pointer-events: none; }
.dc-toast.dc-toast-interactive { pointer-events: auto; display: inline-flex; align-items: center; gap: 10px; }
.dc-toast-action { pointer-events: auto; padding: 2px 8px; border-radius: 6px; border: 1px solid currentColor; background: transparent;
  color: inherit; cursor: pointer; font-weight: 600; }
.dc-toast-action:hover { background: color-mix(in srgb, currentColor 14%, transparent); }
.dc-muted { color: var(--dc-muted); }
.dc-side-empty { padding: 10px; color: var(--dc-muted); }
.dc-board-export { display: inline-flex; align-items: center; gap: 3px; height: 20px; padding: 0 6px; margin-left: 4px; border-radius: 4px;
  border: 1px solid var(--dc-border); background: var(--dc-surface); color: var(--dc-muted); font: inherit; font-size: 11px; cursor: pointer;
  opacity: 0.75; transition: opacity .12s, background .12s, color .12s; }
.dc-board:hover .dc-board-export, .dc-board-export:focus-visible { opacity: 1; }
.dc-board-export:hover { background: var(--dc-surface2); color: var(--dc-fg); }
.dc-board-export:disabled { opacity: 0.4; cursor: default; }
.dc-board-export svg { width: 12px; height: 12px; }
.dc-board.dc-drop-over { outline: 2px dashed var(--dc-accent); outline-offset: 6px; }
.dc-board-drop-badge { position: absolute; inset: 0; z-index: 5; display: grid; place-items: center; pointer-events: none;
  background: color-mix(in srgb, var(--dc-accent) 12%, transparent); color: var(--dc-fg); font-weight: 600; font-size: 14px; }
.dc-board-drop-badge span { padding: 6px 12px; border-radius: 8px; background: var(--dc-surface); border: 1px solid var(--dc-accent);
  box-shadow: 0 4px 12px rgba(0,0,0,.2); }
.dc-board-stale { align-self: center; flex: none; display: inline-flex; align-items: center; gap: 5px; height: 20px; padding: 0 7px; border-radius: 99px;
  border: 1px solid color-mix(in srgb, var(--dc-warning) 38%, var(--dc-border)); cursor: pointer; font-size: 11px !important; white-space: nowrap;
  background: color-mix(in srgb, var(--dc-warning) 9%, var(--dc-surface)); }
.dc-board-stale:hover { background: color-mix(in srgb, var(--dc-warning) 18%, var(--dc-surface)); }
.dc-board-label-compact .dc-board-stale { width: 20px; padding: 0; justify-content: center; }
.dc-board-label-compact .dc-board-stale-text { display: none; }
.dc-side-title { display: none; padding-left: 8px; font-size: 14px; font-weight: 600; white-space: nowrap; }
.dc-side-impact .dc-side-title { display: block; }
.dc-side-impact .dc-tab { display: none !important; }
.dc-side.dc-side-impact { width: 360px; }
.dc-root.dc-narrow .dc-side.dc-side-impact { width: 100%; height: 64%; }
.dc-impact-scroll { flex: 1; min-height: 0; overflow: auto; overscroll-behavior: contain; padding: 10px 12px 16px; display: flex; flex-direction: column; gap: 10px; }
.dc-impact-scroll > * { flex: none; }
.dc-impact p { margin: 0; line-height: 1.55; overflow-wrap: anywhere; }
.dc-impact .dc-muted { font-size: 12px; }
.dc-impact button:focus-visible, .dc-impact summary:focus-visible, .dc-board-stale:focus-visible, .dc-bar-btn:focus-visible {
  outline: 2px solid var(--dc-accent); outline-offset: 1px; }
.dc-impact-target { display: flex; align-items: center; justify-content: space-between; gap: 8px; font-size: 12px; }
.dc-impact-ref { display: flex; align-items: baseline; gap: 7px; min-width: 0; }
.dc-impact-ref b { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 600; }
.dc-impact-ref code { color: var(--dc-muted); font: 11.5px ui-monospace, SFMono-Regular, Menlo, monospace; }
.dc-impact-target .dc-mini, .dc-impact-section .dc-mini { flex: none; }
.dc-impact-target .dc-mini svg { width: 12px; height: 12px; }
.dc-impact-card { padding: 10px 12px; border: 1px solid var(--dc-border); border-radius: 8px; background: var(--dc-bg);
  display: flex; flex-direction: column; gap: 8px; }
.dc-impact-quiet { background: transparent; }
.dc-impact-quiet p { font-size: 12px; color: var(--dc-muted); }
.dc-impact-card > .dc-btn { align-self: flex-start; }
.dc-impact-card.dc-impact-focus { border-color: color-mix(in srgb, var(--dc-fg) 42%, var(--dc-border)); background: var(--dc-surface2); }
.dc-impact-card-head { display: flex; align-items: center; gap: 6px; min-height: 24px; }
.dc-impact-check { flex: none; width: 15px; height: 15px; margin: 0; accent-color: var(--dc-accent); cursor: pointer; }
.dc-impact-check:disabled { cursor: default; }
.dc-impact-title { flex: 1; min-width: 0; padding: 0; border: 0; background: transparent; text-align: left; font-weight: 600 !important; cursor: pointer;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dc-impact-title:hover { text-decoration: underline; text-underline-offset: 3px; }
.dc-impact-kind, .dc-impact-pill { flex: none; display: inline-flex; align-items: center; gap: 4px; height: 18px; padding: 0 6px; border-radius: 99px;
  border: 1px solid var(--dc-border); color: var(--dc-muted); font-size: 11px; font-weight: 500; white-space: nowrap; }
.dc-impact-kind { border-radius: 4px; }
.dc-kind-screenshot { background: var(--dc-surface2); color: var(--dc-fg); }
.dc-impact-level::before { content: ""; width: 6px; height: 6px; border-radius: 3px; background: var(--dc-muted); }
.dc-impact-level[data-level="high"]::before { background: var(--dc-danger); }
.dc-impact-level[data-level="medium"]::before { background: var(--dc-warning); }
.dc-impact-level[data-level="low"]::before { background: var(--dc-success); }
.dc-impact-bullets { margin: 0; padding-left: 16px; display: flex; flex-direction: column; gap: 3px; font-size: 12px; line-height: 1.55; color: var(--dc-muted); }
.dc-impact-working { display: flex; align-items: center; gap: 8px; font-size: 12px; }
.dc-impact-error { color: var(--dc-danger); font-size: 12px; }
.dc-impact-warn { color: var(--dc-warning); font-size: 12px; }
.dc-impact-clear { padding: 12px 0; color: var(--dc-muted); text-align: center; }
.dc-impact-section { display: flex; align-items: center; justify-content: space-between; margin-top: 4px; font-size: 12px; font-weight: 600; }
.dc-impact-actions { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.dc-impact-actions .dc-btn:not(.dc-mini), .dc-impact-card > .dc-btn { height: 26px; font-size: 12px; }
.dc-impact-board .dc-impact-actions { margin-left: -2px; margin-right: -8px; gap: 2px; }
.dc-impact-board .dc-impact-actions .dc-btn { padding: 0 7px; }
.dc-impact-confirm { display: flex; flex-direction: column; gap: 8px; padding: 10px 11px; border-radius: 7px; border: 1px solid var(--dc-border); background: var(--dc-surface2); font-size: 12px; }
.dc-impact-confirm-text { color: var(--dc-fg); font-weight: 500; }
.dc-file { display: flex; align-items: baseline; gap: 6px; min-width: 0; padding: 1px 0; font-size: 12px; line-height: 1.6; }
.dc-file-name { flex: none; max-width: 70%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dc-file-dir { flex: 1; min-width: 0; color: var(--dc-muted); font-size: 11px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dc-file-tag { flex: none; margin-left: auto; color: var(--dc-muted); font-size: 11px; }
.dc-fold { font-size: 12px; }
.dc-fold > summary { padding: 2px 0; color: var(--dc-muted); cursor: pointer; border-radius: 4px; }
.dc-fold > summary:hover { color: var(--dc-fg); }
.dc-fold > .dc-file { padding-left: 14px; }
.dc-impact-fresh-item { padding: 2px 0; }
.dc-impact-fresh-item > .dc-fold { padding-left: 14px; }
.dc-impact-fresh-row { display: flex; align-items: center; gap: 8px; width: 100%; height: 30px; padding: 0 0 0 14px; border: 0; background: transparent; cursor: pointer; text-align: left; }
.dc-impact-fresh-row > span:first-child { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dc-impact-foot[hidden] { display: none; }
.dc-impact-foot .dc-hint { margin: 0; text-align: center; }
.dc-scope-field { display: flex; flex-direction: column; gap: 4px; font-size: 12px; font-weight: 500; }
.dc-scope-input { min-height: 32px; padding: 6px 8px; resize: none; font: 12px/1.5 ui-monospace, SFMono-Regular, Menlo, monospace; }
.dc-target-wrap { display: flex; flex-direction: column; gap: 6px; position: relative; }
.dc-target-label { font-size: 11px; color: var(--dc-muted); display: flex; align-items: center; justify-content: space-between; }
.dc-send-options { display: flex; align-items: stretch; gap: 6px; width: 100%; }
.dc-send-auto { flex: 1; min-width: 0; height: 30px; padding: 0 9px; border-radius: 7px; border: 1px solid var(--dc-border);
  background: var(--dc-bg); color: var(--dc-fg); font: inherit; font-size: 12px; display: inline-flex; align-items: center; gap: 6px;
  cursor: pointer; text-align: left; }
.dc-send-auto.dc-on { border-color: var(--dc-accent); background: color-mix(in srgb, var(--dc-accent) 10%, var(--dc-bg)); }
.dc-send-auto.dc-missing { border-color: var(--dc-border); color: var(--dc-muted); }
.dc-send-auto-dot { width: 6px; height: 6px; border-radius: 99px; flex: none; background: var(--dc-accent); }
.dc-send-auto.dc-missing .dc-send-auto-dot { background: var(--dc-muted); opacity: 0.45; }
.dc-send-auto-text { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 500; }
.dc-send-new-split { display: inline-flex; align-items: stretch; flex: none; border-radius: 7px; border: 1px solid var(--dc-border);
  background: var(--dc-bg); overflow: hidden; }
.dc-send-new-btn { height: 28px; padding: 0 8px; border: 0; background: transparent; color: var(--dc-fg); font: inherit; font-size: 12px;
  font-weight: 500; display: inline-flex; align-items: center; gap: 4px; cursor: pointer; white-space: nowrap; }
.dc-send-new-btn:hover:not(:disabled) { background: var(--dc-surface2); }
.dc-send-new-btn:disabled { opacity: 0.45; cursor: default; }
.dc-send-new-btn svg { width: 13px; height: 13px; flex: none; }
.dc-send-model-btn { height: 28px; width: 22px; padding: 0; border: 0; border-left: 1px solid var(--dc-border); background: transparent;
  color: var(--dc-muted); display: inline-flex; align-items: center; justify-content: center; cursor: pointer; }
.dc-send-model-btn:hover:not(:disabled) { background: var(--dc-surface2); color: var(--dc-fg); }
.dc-send-model-btn:disabled { opacity: 0.45; cursor: default; }
.dc-send-model-btn svg { width: 12px; height: 12px; }
.dc-model-menu { position: absolute; left: 0; right: 0; bottom: calc(100% + 6px); z-index: 28; max-height: 286px; overflow-y: scroll;
  overscroll-behavior: contain; scrollbar-width: thin; scrollbar-color: var(--dc-border) transparent; scroll-padding-block: 6px;
  padding: 6px 4px 10px 6px; border-radius: 10px; background: var(--dc-surface); border: 1px solid var(--dc-border);
  box-shadow: 0 12px 32px rgba(0,0,0,.26); display: flex; flex-direction: column; gap: 2px; }
.dc-model-menu::-webkit-scrollbar { width: 6px; }
.dc-model-menu::-webkit-scrollbar-track { background: transparent; margin: 6px 0; }
.dc-model-menu::-webkit-scrollbar-thumb { background: color-mix(in srgb, var(--dc-muted) 42%, transparent); border-radius: 99px; }
.dc-model-menu::-webkit-scrollbar-thumb:hover { background: color-mix(in srgb, var(--dc-muted) 65%, transparent); }
.dc-model-menu[hidden] { display: none; }
.dc-model-group { padding: 7px 8px 3px; font-size: 10.5px; font-weight: 600; color: var(--dc-muted); letter-spacing: 0.25px; flex: none; }
.dc-model-item { width: 100%; flex: none; border: 0; border-radius: 6px; background: transparent; color: var(--dc-fg); padding: 7px 8px;
  text-align: left; font: inherit; font-size: 12px; cursor: pointer; display: flex; flex-direction: column; gap: 1px; }
.dc-model-item:hover { background: var(--dc-surface2); }
.dc-model-item.dc-selected { background: color-mix(in srgb, var(--dc-accent) 12%, transparent); }
.dc-model-item-head { display: flex; align-items: center; justify-content: space-between; gap: 6px; width: 100%; }
.dc-model-item-check { color: var(--dc-accent); font-weight: 700; flex: none; }
.dc-model-item-title { font-weight: 500; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dc-model-item-sub { font-size: 11px; color: var(--dc-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
@media (prefers-reduced-motion: reduce) { .dc-dot { animation: none; } }
.dc-readonly-banner { position: absolute; left: 16px; right: 16px; top: 12px; z-index: 14; padding: 8px 12px; border-radius: 8px;
  background: var(--dc-surface); border: 1px solid var(--dc-warning); color: var(--dc-fg); font-size: 12px;
  display: flex; align-items: center; gap: 8px; box-shadow: 0 4px 12px rgba(0,0,0,.15); }
`;
