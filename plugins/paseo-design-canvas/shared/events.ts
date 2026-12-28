import { defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";
import { panelPlacementSchema } from "./settings";

/** A design that an agent of a workspace created or changed. */
export const designChangeSchema = z.object({
  workspaceId: z.string(),
  storageKey: z.string().nullable(),
  slug: z.string(),
  designId: z.string().nullable(),
  title: z.string(),
  agentId: z.string().nullable(),
  /** When the workspace first worked on this design. */
  firstAt: z.number(),
  changedAt: z.number(),
});
export type DesignChange = z.infer<typeof designChangeSchema>;

export const canvasEventSchema = z.discriminatedUnion("type", [
  /** All recent changes, sent first since they may have happened while no client was connected. */
  z.object({ type: z.literal("recent"), changes: z.array(designChangeSchema) }),
  z.object({ type: z.literal("changed"), change: designChangeSchema }),
  /** The list of designs is out of date on this host. */
  z.object({ type: z.literal("home") }),
]);
export type CanvasEvent = z.infer<typeof canvasEventSchema>;

export const canvasEvents = defineSubscription({
  name: "canvas_events",
  input: z.object({}),
  event: canvasEventSchema,
});

export const canvasPresence = defineSubscription({
  name: "canvas_presence",
  input: z.object({ workspaceIds: z.array(z.string().min(1)).min(1) }),
  event: z.object({ active: z.array(z.string()), placement: panelPlacementSchema }),
});
