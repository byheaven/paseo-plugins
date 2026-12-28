import { z } from "zod";
import { anchorRegionSchema, commentStatusSchema, editTextSchema, moveStyleSchema, rectSchema, type TextTarget, textTargetSchema } from "./design";

/** Every message carries this marker, so the canvas ignores whatever else a design posts. */
export const PROTOCOL_MARK = "design-canvas/1";

/** Move selects and drags elements, Hand pans, Comment pins comments, Preview clicks through the prototype. */
export const canvasModeSchema = z.enum(["move", "hand", "comment", "preview"]);
export type CanvasMode = z.infer<typeof canvasModeSchema>;

/** What the runtime reports about a picked element; the canvas adds the artboard id. */
export const pickedSchema = z.object({
  dcId: z.string().max(120).optional(),
  path: z.string().max(2000),
  tag: z.string().max(40),
  text: z.string().max(200),
  html: z.string().max(1200),
  /** In page coordinates (element rect for DOM picks, or point/box rect for region picks). */
  rect: rectSchema,
  region: anchorRegionSchema.optional(),
});
export type Picked = z.infer<typeof pickedSchema>;

export const pinSchema = z.object({
  id: z.string(),
  number: z.number().int(),
  status: commentStatusSchema,
  dcId: z.string().optional(),
  path: z.string(),
  rect: rectSchema,
  region: anchorRegionSchema.optional(),
});
export type Pin = z.infer<typeof pinSchema>;

export type ToRuntime =
  | { mark: typeof PROTOCOL_MARK; type: "mode"; mode: CanvasMode }
  | { mark: typeof PROTOCOL_MARK; type: "pins"; pins: Pin[]; selectedId: string | null }
  | { mark: typeof PROTOCOL_MARK; type: "guides"; on: boolean }
  /** The canvas zoom, so pins and outlines keep their size on screen. */
  | { mark: typeof PROTOCOL_MARK; type: "zoom"; zoom: number }
  | { mark: typeof PROTOCOL_MARK; type: "clear-selection" }
  /** Sets inline style on a named element, for undo and redo. */
  | { mark: typeof PROTOCOL_MARK; type: "set-style"; dcId: string; style: Record<string, string> }
  /** Sets a text node's text, for undo and redo. */
  | { mark: typeof PROTOCOL_MARK; type: "set-text"; target: TextTarget; text: string }
  /** The Tweaks panel's variables, to count what each drives and to light up tweaks on hover; [] when it is closed. */
  | { mark: typeof PROTOCOL_MARK; type: "tweak-scan"; names: string[] }
  /** Outline what this variable drives and fade the rest; null stops. */
  | { mark: typeof PROTOCOL_MARK; type: "tweak-show"; name: string | null }
  /** CSS custom properties on the page's root; "" removes one so the page's own value applies. */
  | { mark: typeof PROTOCOL_MARK; type: "tweaks"; vars: Record<string, string> }
  /** Whether the page's animations, frames and timers run, or it is held as it looks now. */
  | { mark: typeof PROTOCOL_MARK; type: "run"; on: boolean }
  /** The pointer is over the canvas, not this page; iframes do not always hear it leave. */
  | { mark: typeof PROTOCOL_MARK; type: "clear-hover" }
  /** The Properties panel opened or closed: report the named elements and the selection while it is open. */
  | { mark: typeof PROTOCOL_MARK; type: "layers"; on: boolean }
  /** Select a named element with the Move tool; null clears. */
  | { mark: typeof PROTOCOL_MARK; type: "select"; id: string | null }
  /** Outline a named element, for the panel row under the pointer; null stops. */
  | { mark: typeof PROTOCOL_MARK; type: "point"; id: string | null }
  /** Mobile stage viewport commands sent from React Native host into HtmlFrame. */
  | { mark: typeof PROTOCOL_MARK; type: "fit" }
  | { mark: typeof PROTOCOL_MARK; type: "zoom-readable" }
  | { mark: typeof PROTOCOL_MARK; type: "zoom-step"; direction: 1 | -1 }
  | { mark: typeof PROTOCOL_MARK; type: "focus-rect"; rect: z.infer<typeof rectSchema> }
  | { mark: typeof PROTOCOL_MARK; type: "focus-pin"; id: string }
  | { mark: typeof PROTOCOL_MARK; type: "comment-tool"; tool: "tap" | "box" }
  | { mark: typeof PROTOCOL_MARK; type: "stage-theme"; background: string };

/** A message to the runtime before the marker is added. */
export type RuntimeCommand = ToRuntime extends infer Message
  ? Message extends ToRuntime
    ? Omit<Message, "mark">
    : never
  : never;

const base = { mark: z.literal(PROTOCOL_MARK), instanceId: z.string().max(64).optional() };

/** Messages from a design's iframe. The design's own scripts can post too, so all of it is validated. */
/** A named element, and the index of the nearest named element around it (-1 for none). */
export const layerNodeSchema = z.object({ id: z.string().min(1).max(120), tag: z.string().max(40), parent: z.number().int().min(-1) });
export type LayerNode = z.infer<typeof layerNodeSchema>;

/** The selected element, as the Properties panel shows it. `rect` is in page coordinates. */
export const selectionSchema = z.object({
  id: z.string().max(120),
  tag: z.string().max(40),
  text: z.string().max(200),
  rect: rectSchema,
  styles: z.record(z.string().max(40), z.string().max(200)),
});
export type Selection = z.infer<typeof selectionSchema>;

export const fromRuntimeSchema = z.discriminatedUnion("type", [
  z.object({ ...base, type: z.literal("ready"), height: z.number(), instanceId: z.string().max(64).optional() }),
  z.object({ ...base, type: z.literal("size"), height: z.number(), instanceId: z.string().max(64).optional() }),
  /** Mobile stage reports current zoom percentage and whether the user zoomed/panned away from fit. */
  z.object({
    ...base,
    type: z.literal("zoom-state"),
    zoom: z.number(),
    fitZoom: z.number(),
    isFit: z.boolean(),
    instanceId: z.string().max(64).optional(),
  }),
  /** `viewport` is the element's box in the iframe's viewport, for placing the comment box. */
  z.object({ ...base, type: z.literal("pick"), picked: pickedSchema, viewport: rectSchema, instanceId: z.string().max(64).optional() }),
  z.object({ ...base, type: z.literal("pin"), id: z.string(), viewport: rectSchema, instanceId: z.string().max(64).optional() }),
  /** Runtime reply to `focus-pin` with the live-resolved page & viewport rects of the pin/region. */
  z.object({ ...base, type: z.literal("pin-location"), id: z.string(), rect: rectSchema, viewport: rectSchema, instanceId: z.string().max(64).optional() }),
  z.object({
    ...base,
    type: z.literal("wheel"),
    deltaX: z.number(),
    deltaY: z.number(),
    zoom: z.boolean(),
    x: z.number(),
    y: z.number(),
  }),
  /** The pointer moved over the page; at most once a second. */
  z.object({ ...base, type: z.literal("pointed") }),
  /** The middle button went down at `x`, `y` (or came up) over the page; the canvas follows the drag itself. */
  z.object({ ...base, type: z.literal("pan"), phase: z.enum(["start", "end"]), x: z.number(), y: z.number() }),
  z.object({
    ...base,
    type: z.literal("key"),
    key: z.string().max(20),
    meta: z.boolean(),
    shift: z.boolean(),
  }),
  /** The Move tool moved a named element; `before` and `after` are its inline values. */
  z.object({ ...base, type: z.literal("moved"), dcId: z.string().min(1).max(120), before: moveStyleSchema, after: moveStyleSchema }),
  /** The Move tool was pressed on something it cannot move. */
  z.object({ ...base, type: z.literal("unmovable"), reason: z.enum(["no-id", "unit"]) }),
  /** The user finished editing a text node in the Move tool. */
  z.object({ ...base, type: z.literal("text-edited"), target: textTargetSchema, before: editTextSchema, after: editTextSchema }),
  /** How many elements of this page each listed variable drives. */
  z.object({ ...base, type: z.literal("tweak-uses"), counts: z.record(z.string().max(64), z.number().int().min(0)) }),
  /** The listed variables that drive the element under the pointer. */
  z.object({ ...base, type: z.literal("tweak-hover"), names: z.array(z.string().max(64)).max(40) }),
  /** A double click found no text the canvas can edit. */
  z.object({ ...base, type: z.literal("uneditable"), reason: z.enum(["no-text", "svg"]) }),
  /** Text editing started or ended; the canvas holds reloads of the page meanwhile. */
  z.object({ ...base, type: z.literal("editing"), on: z.boolean() }),
  /** A click on a link to another page of the design, e.g. `checkout.html`. */
  z.object({ ...base, type: z.literal("navigate"), file: z.string().max(200), instanceId: z.string().max(64).optional() }),
  /** The page's named elements, while the Properties panel is open. */
  z.object({ ...base, type: z.literal("layers"), nodes: z.array(layerNodeSchema).max(2000) }),
  /** What the Move tool has selected on this page, while the Properties panel is open. */
  z.object({ ...base, type: z.literal("selection"), node: selectionSchema.nullable() }),
]);
export type FromRuntime = z.infer<typeof fromRuntimeSchema>;
