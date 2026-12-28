import { type Comment, DESIGN_DIR, type DesignKind, formatRegionCoordinates, type Manifest } from "./design";
import { formatClock, hasVideo } from "./video";
import { cssValue, effectiveValue, prune, TWEAKS_CSS, type TweakValues } from "./tweaks";

/** The agent label that gives an agent the design tools even before its workspace uses the canvas. */
export const ENABLED_LABEL = "design-canvas/enabled";

function oneLine(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function designLocation(slug: string, storagePath?: string | null): { dir: string; guide: string } {
  if (storagePath) {
    const clean = storagePath.replace(/\/+$/, "");
    return { dir: `${clean}/${slug}/`, guide: `${clean}/README.md` };
  }
  return { dir: `${DESIGN_DIR}/${slug}/`, guide: `${DESIGN_DIR}/README.md` };
}

/** Deterministic client messageId so retries or double-clicks do not duplicate prompts. */
export function buildStableMessageId(prefix: string, slug: string, tokens: readonly string[]): string {
  const raw = `${prefix}:${slug}:${[...tokens].sort().join(",")}`;
  let hash = 2166136261;
  for (let i = 0; i < raw.length; i++) {
    hash ^= raw.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  const hex = (hash >>> 0).toString(16).padStart(8, "0");
  return `dc-${prefix}-${slug.slice(0, 24)}-${hex}`;
}

/** Where the original of each clip is, by its source id. */
export type ClipPaths = Readonly<Record<string, string>>;

/** One comment as the agent reads it: where it points, then what the user asked. */
export function formatComment(comment: Comment, manifest: Manifest | null, paths: ClipPaths = {}): string {
  const { anchor } = comment;
  const artboard = manifest?.artboards.find((candidate) => candidate.id === anchor.artboardId);
  const { clip } = anchor;
  const where = artboard ? `${artboard.title} (${clip ? `id ${artboard.id}` : artboard.file})` : anchor.artboardId;
  const element = anchor.dcId ? `[data-dc-id="${anchor.dcId}"]` : anchor.path;
  const lines = [`#${comment.number} on ${where}`];
  if (clip) {
    const isCurrent = artboard?.video?.sourceId === clip.sourceId;
    const file = paths[clip.sourceId] ?? (isCurrent ? artboard!.video!.fileName : "a file that is no longer known");
    lines.push(`  Video: ${file}${isCurrent ? "" : " (an earlier cut of this clip)"}`);
    lines.push(`  Time: ${formatClock(clip.time, true)} (${clip.time.toFixed(3)} s)`);
    if (anchor.region) lines.push(`  Region: ${formatRegionCoordinates(anchor.region)} of the picture`);
  } else {
    lines.push(`  Element: <${anchor.tag}> ${element}`);
    if (anchor.region) lines.push(`  Region: ${formatRegionCoordinates(anchor.region)} within element`);
  }
  if (anchor.text) lines.push(`  Text: "${oneLine(anchor.text, 120)}"`);
  lines.push(`  Comment: ${comment.body.replace(/\n/g, "\n    ")}`);
  if (comment.status === "resolved" && comment.resolution) lines.push(`  Resolved: ${oneLine(comment.resolution, 200)}`);
  return lines.join("\n");
}

/** The message the canvas sends when the user hands over a batch of comments. */
export function commentsPrompt(
  slug: string,
  manifest: Manifest | null,
  comments: readonly Comment[],
  storagePath?: string | null,
  paths?: ClipPaths,
): string {
  const title = manifest ? `"${manifest.title}" ` : "";
  const { dir, guide } = designLocation(slug, storagePath);
  return [
    `Please revise the design ${title}in ${dir} for ${comments.length === 1 ? "this comment" : `these ${comments.length} comments`} from the Design canvas:`,
    "",
    comments.map((comment) => formatComment(comment, manifest, paths)).join("\n\n"),
    "",
    ...(hasVideo(manifest)
      ? [
          `To see what a comment means, extract the frame at its time from the video. Once a new cut is rendered, call design_add_videos for "${slug}" with the same id to put it in the clip's place.`,
          "",
        ]
      : []),
    `Keep existing data-dc-id attributes. When done, call design_resolve_comments for "${slug}" with each comment you handled and one line on what you changed for it. Without that tool, mark them resolved in ${dir}comments.json as ${guide} describes.`,
  ].join("\n");
}

const KIND_NAMES: Record<DesignKind, string> = {
  prototype: "high-fidelity prototype",
  wireframe: "low-fidelity wireframe",
  "one-pager": "one-pager",
  slides: "slide deck, one artboard per slide",
  other: "design",
};

/** The message that starts a new design. */
export function newDesignPrompt(brief: string, kind?: DesignKind, storagePath?: string | null): string {
  const guide = storagePath ? `${storagePath.replace(/\/+$/, "")}/README.md` : `${DESIGN_DIR}/README.md`;
  return [
    "Create a new design on the Design canvas:",
    "",
    brief.trim(),
    ...(kind ? ["", `Make it a ${KIND_NAMES[kind]} (kind "${kind}" in design_create).`] : []),
    "",
    `Use design_create to set it up (it returns the exact directory to write into; read ${guide} for conventions), then write each artboard as a complete, self-contained HTML page with local CSS and assets only. Give elements the user may comment on a data-dc-id. When the request leaves room for interpretation, show 2 or 3 variants as artboards in one group.`,
  ].join("\n");
}

/** The first message of a chat started from a design: the user's own words, then what they are about. */
export function designChatPrompt(
  slug: string,
  manifest: Manifest | null,
  text: string,
  storagePath?: string | null,
): string {
  const { dir } = designLocation(slug, storagePath);
  return `${text.trim()}\n\n(Design ${manifest ? `"${manifest.title}", ` : ""}${dir}; start with design_read)`;
}

/** The tweaks with their current values, one per line, for the agent. */
export function formatTweaks(manifest: Manifest, values: TweakValues): string {
  const tweaks = manifest.tweaks ?? [];
  if (tweaks.length === 0) return "No tweaks declared.";
  return tweaks
    .map((tweak) => {
      const value = effectiveValue(tweak, values);
      const changed = tweak.id in values ? ` (default ${cssValue(tweak, tweak.default)})` : "";
      return `- ${tweak.id} "${tweak.label}": ${tweak.var} = ${cssValue(tweak, value)}${changed}`;
    })
    .join("\n");
}

/** Asks the agent to make the values set on the canvas the design's own. */
export function applyTweaksPrompt(
  slug: string,
  manifest: Manifest,
  values: TweakValues,
  storagePath?: string | null,
): string {
  const tweaks = manifest.tweaks ?? [];
  const changed = prune(tweaks, values);
  const { dir } = designLocation(slug, storagePath);
  const lines = tweaks
    .filter((tweak) => tweak.id in changed)
    .map((tweak) => `- ${tweak.id} "${tweak.label}": ${tweak.var} = ${cssValue(tweak, changed[tweak.id]!)} (now ${cssValue(tweak, tweak.default)})`);
  return [
    `Please make these tweak values from the Design canvas part of the design "${manifest.title}" in ${dir}:`,
    "",
    lines.join("\n"),
    "",
    `Set each variable to its new value in the pages' CSS and make it that tweak's default with design_set_tweaks (or in design.json), so the design looks the same without ${TWEAKS_CSS}. Change nothing else.`,
  ].join("\n");
}

/** Asks the agent to pick what is worth tuning in a design and expose it as tweaks. */
export function tweaksPrompt(slug: string, manifest: Manifest | null, storagePath?: string | null): string {
  const title = manifest ? `"${manifest.title}" ` : "";
  const { dir, guide } = designLocation(slug, storagePath);
  const existing = manifest?.tweaks?.length ? ` It already has ${manifest.tweaks.map((tweak) => tweak.id).join(", ")}; keep those and add what is missing.` : "";
  return [
    `Please add tweaks to the design ${title}in ${dir}: the 3 to 6 values most worth tuning by hand, such as the accent color, spacing, corner radius, type scale or a layout switch.${existing}`,
    "",
    `Make the pages read each one from a CSS custom property on :root, declare them with design_set_tweaks (or in the "tweaks" list of design.json, as ${guide} describes), keep each default equal to the value in the CSS, and link ${TWEAKS_CSS} last in each page's <head>. Don't change how the design looks at the defaults.`,
  ].join("\n");
}
