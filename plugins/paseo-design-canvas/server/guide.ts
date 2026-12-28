import { ASSETS_DIR, SIZE_PRESETS } from "../shared/design";
import { TWEAKS_CSS, TWEAKS_FILE } from "../shared/tweaks";

const sizes = Object.entries(SIZE_PRESETS)
  .map(([name, size]) => `${name} ${size.width}x${size.height}`)
  .join(", ");

/** Written to <storageRoot>/README.md and referenced by design_create, so agents without tools follow it too. */
export const DESIGN_GUIDE = `# Designs

This folder holds designs shown on the Design canvas in Paseo. The user looks at them there,
points at elements and writes comments, and asks you to revise. By default Paseo stores this
folder outside your Git repository (under \`~/.paseo/design-canvas/\`) so design exploration
never pollutes repository files or collides with existing \`design/\` folders.

The folder belongs to the project: every chat and worktree of it works on the same designs, and a
file you save is what the user sees next. Revise a design in place instead of copying it.

## Layout

- \`<slug>/design.json\`: the design's manifest.
- \`<slug>/<artboard>.html\`: one self-contained HTML page per artboard.
- \`<slug>/${ASSETS_DIR}/\`: local images uploaded or dropped onto the canvas.
- \`<slug>/comments.json\`: the user's comments, written by the canvas. Only mark comments resolved (below).
- \`<slug>/${TWEAKS_FILE}\` and \`${TWEAKS_CSS}\`: the tweak values the user set, written by the canvas. Don't edit them.
- \`canvas.json\`: marks this storage root as active and remembers workspace/agent links.

Always write to the exact directory returned by \`design_create\` or \`design_list\`.

\`design.json\`:

\`\`\`json
{
  "version": 1,
  "title": "Pricing page",
  "kind": "prototype",
  "description": "What this design is for, in a sentence or two.",
  "artboards": [
    { "id": "desktop", "title": "Desktop", "file": "desktop.html", "width": 1440 },
    { "id": "mobile", "title": "Mobile", "file": "mobile.html", "width": 390, "height": 844 }
  ]
}
\`\`\`

- \`madeWith\` is the provider of the agent that made the design (claude, codex, ...), whose icon the user sees on it.
- \`kind\` is one of prototype, wireframe, one-pager, slides, other.
- \`id\` uses lowercase letters, digits and dashes; \`file\` is an .html file in the same folder.
- \`width\` is the artboard width in CSS pixels. Presets: ${sizes}.
- \`height\` fixes a screen height; leave it out to show the whole page.
- Artboards with the same \`group\` are variants of one screen and sit side by side.

## Writing pages

- Each page is complete HTML that works offline. Put CSS in \`<style>\` or in local .css files,
  and use local images and fonts. The canvas blocks loading from the network, CDNs included.
- Scripts run inside the sandboxed preview, so prototypes can be interactive. Keep them local too.
  (PNG export disables scripts for deterministic snapshots, so ensure initial DOM renders cleanly.)
- Put \`data-dc-id="<short-name>"\` on every element the user may want to talk about: sections,
  cards, buttons, headings, images, form fields. Keep existing ids when you revise, so comments
  stay attached to their elements.
- Put values worth tuning (colors, spacing, radii, font sizes) in CSS custom properties on \`:root\`.
- When asked for options, add variants as new artboards in one group instead of overwriting.
- The user can drag elements on the canvas, fix text inline, or drop/paste images into \`${ASSETS_DIR}/\`.
  Treat these edits as the user's intent: keep them, or fold them into clean layout when you revise.

## Videos

Show finished video files with the design_add_videos tool, a whole batch in one design. The user plays
the originals from where they are and comments on a moment and a spot in the picture; keep the files at
their paths while they are being reviewed. A comment names the file and the time: extract that frame to
see what it is about. To show a new cut, call the tool again with the clip's id. Designs with video stay
on this computer and never sync to GitHub. Don't write their artboards or posters yourself.

## Tweaks

Tweaks are controls the canvas shows beside a design, so the user can tune it without a round trip.
Each one drives a CSS custom property that the pages read. Declare them in design.json (or with the
design_set_tweaks tool):

\`\`\`json
"tweaks": [
  { "id": "accent", "label": "Accent", "type": "color", "var": "--accent", "default": "#d97757" },
  { "id": "gap", "label": "Card gap", "type": "range", "var": "--card-gap", "min": 8, "max": 48, "step": 4, "unit": "px", "default": 24 },
  { "id": "badge", "label": "Show badge", "type": "toggle", "var": "--badge-display", "on": "inline-flex", "off": "none", "default": true },
  { "id": "hero", "label": "Hero", "type": "select", "var": "--hero-align",
    "options": [{ "label": "Left", "value": "start" }, { "label": "Center", "value": "center" }], "default": "start" }
]
\`\`\`

- Set each variable on \`:root\` in the page's CSS with the same value as \`default\`, and use it with
  \`var(--name)\`. Toggles and selects switch the variable between CSS values, e.g.
  \`display: var(--badge-display)\` or \`justify-content: var(--hero-align)\`.
- Link \`<link rel="stylesheet" href="${TWEAKS_CSS}">\` last in each page's \`<head>\`: it holds the user's
  values, so the page looks the same outside the canvas.
- When revising, keep the tweaks and the user's values; design_read lists them. Fold a value into
  the design (and its \`default\`) only when the user asks.

## Comments

Comments arrive as a message listing each comment's number, artboard, the element it points at
(its data-dc-id or CSS path, and a text excerpt) and what the user wants. Make the change, then
mark the comments resolved with the design_resolve_comments tool, with one line per comment on
what you changed for it.
Without the tool, edit comments.json yourself: set each handled comment's \`status\` to
\`"resolved"\` and add a \`"resolution"\` with that one line. Change nothing else in the file.

## GitHub Sync, PR Decision Cards & Living Design

- **Portable storage**: Design Canvas can sync portable design bundles (\`designs/<slug>/\`) to an
  orphan \`design-canvas\` branch in the workspace's GitHub repository without touching your working
  tree. Use \`design_sync\` to sync explicitly; public repositories stay local-only unless allowlisted.
- **PR Decision Card**: Call \`design_publish_pr\` to snapshot a design, render 1x PNG previews, push
  both atomically to \`design-canvas\`, and update the single in-place Decision Card comment on the PR.
- **Living Design**: Call \`design_set_living\` with shared \`watchPaths\` or per-artboard \`artboards\` (\`watchPaths\` + \`kind: "html" | "screenshot"\`, plus \`markReflected: true\` or \`markReflectedArtboardIds\` after updating the design to match \`HEAD\`). Canvas checks staleness deterministically at zero LLM cost and separates HTML incremental refreshes from screenshot recapture handoffs.
`;
